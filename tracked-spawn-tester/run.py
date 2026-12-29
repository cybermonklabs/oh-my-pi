"""
Fork measurement of a real omp program (INFRA-8609, scratch): omp holds written memory, a scripted model has the
agent call the bash tool with /bin/true, and an extension times each call and the main thread's 1 ms timer.

usage: python3 -I run.py <omp> <label> <fill GiB> <mode serial|par4|sub4> <calls> [--strace] [--commands <file>]

Prints one JSON line per result, prefixed "[fork]".
- memory: omp's Rss, anonymous, AnonHugePages, Swap (smaps_rollup), VmPTE (status) after the fill, and the THP mode
- idle: the 1 ms timer's gaps over 3 s with no call (the baseline)
- calls: per bash call, its time (tool_execution_start to tool_execution_end) and the longest timer gap inside it
- stub: per bash call, from the stub sending the tool call to the next request of that conversation
- with --strace: omp runs under strace (clone, clone3, vfork, fork, execve, seccomp); the clones after the prompt are
  counted as fork (no CLONE_VM), vfork (CLONE_VFORK) and thread (CLONE_THREAD), over every process under omp
  (strace_after_prompt) and, by thread group, for omp itself with the program each child became (strace_omp)
- with --commands: a JSON file {name: command}; serial mode calls them in turn (<calls> in all) and reports the call
  time and the timer gap per name too (by_command), each without its first call
"""
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time

here = os.path.dirname(os.path.abspath(__file__))
omp, label, fill, mode, calls = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5])
use_strace = "--strace" in sys.argv[6:]
commands = json.load(open(sys.argv[sys.argv.index("--commands") + 1])) if "--commands" in sys.argv else None
base = tempfile.mkdtemp(prefix=f"{label}.", dir=os.environ.get("FORK_BASE") or os.path.join(here, "runs"))
home = os.path.join(base, "home")
proj = os.path.join(base, "proj")
tmp = os.path.join(base, "tmp")
agent_dir = os.path.join(home, ".omp", "agent")
for d in (home, proj, tmp, agent_dir):
    os.makedirs(d, exist_ok=True)
out_file = os.path.join(base, "probe.jsonl")
dump_file = os.path.join(base, "tools.json")
stub_log = os.path.join(base, "stub.jsonl")


def out(kind, **data):
    print("[fork] " + json.dumps({"label": label, "fill_gib": float(fill), "mode": mode, "kind": kind, **data}), flush=True)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


port = free_port()
with open(os.path.join(agent_dir, "models.yml"), "w") as f:
    f.write(
        "providers:\n"
        "  forkstub:\n"
        f"    baseUrl: http://127.0.0.1:{port}/v1\n"
        "    apiKey: FORK_STUB_KEY\n"
        "    api: openai-completions\n"
        "    auth: apiKey\n"
        "    models:\n"
        "      - id: fork-stub\n"
        "        name: fork stub\n"
        "        api: openai-completions\n"
        "        reasoning: false\n"
        "        input: [text]\n"
        "        contextWindow: 200000\n"
        "        maxTokens: 8000\n"
    )
stub = subprocess.Popen(
    [sys.executable, "-I", os.path.join(here, "stub.py"), str(port), mode, str(calls), dump_file, stub_log],
    env={**os.environ, **({"STUB_COMMANDS": json.dumps(list(commands.values()))} if commands else {})},
)
env = {
    "PATH": os.environ["PATH"],
    "HOME": home,
    "TMPDIR": tmp,
    "LANG": "C.UTF-8",
    "TERM": "dumb",
    "USER": os.environ.get("USER", "runner"),
    "FORK_STUB_KEY": "fork-stub-key",
    "FORK_OUT": out_file,
    "FORK_FILL_GIB": fill,
    "FORK_BLOCK_MS": os.environ.get("FORK_BLOCK_MS", "0"),
}
cmd = [omp, "--mode", "rpc", "--no-extensions", "--no-skills", "--no-lsp", "-e", os.path.join(here, "fill-ext.ts"), "--model", "forkstub/fork-stub"]
if not label.startswith("published"):
    cmd.append("--offline")
strace_file = os.path.join(base, "strace.txt")
if use_strace:
    cmd = ["strace", "-f", "-qq", "-ttt", "--seccomp-bpf", "-e", "trace=clone,clone3,vfork,fork,execve,seccomp", "-o", strace_file, *cmd]
proc = subprocess.Popen(cmd, cwd=proj, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
events: list[dict] = []
cond = threading.Condition()


def reader():
    for line in proc.stdout:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        with cond:
            events.append(msg)
            cond.notify_all()


threading.Thread(target=reader, daemon=True).start()
errlines: list[str] = []
threading.Thread(target=lambda: errlines.extend(proc.stderr), daemon=True).start()


def records():
    if not os.path.exists(out_file):
        return []
    return [json.loads(l) for l in open(out_file) if l.strip()]


def omp_pid():
    if not use_strace:
        return proc.pid
    # strace's child: the omp process (the first child of strace).
    for _ in range(100):
        try:
            kids = open(f"/proc/{proc.pid}/task/{proc.pid}/children").read().split()
            if kids:
                return int(kids[0])
        except OSError:
            pass
        time.sleep(0.1)
    return proc.pid


def wait_until(pred, timeout, what):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if proc.poll() is not None:
            raise RuntimeError(f"omp ended ({proc.returncode}) while waiting for {what}; stderr tail: {''.join(errlines)[-1500:]}")
        r = pred()
        if r:
            return r
        time.sleep(0.2)
    raise TimeoutError(f"no {what} in {timeout} s; stderr tail: {''.join(errlines)[-1500:]}")


def pick(values, q):
    s = sorted(values)
    return s[min(len(s) - 1, int(q * len(s)))] if s else None


def stats(values):
    v = [round(x, 1) for x in values]
    return {"n": len(v), "median": pick(v, 0.5), "p90": pick(v, 0.9), "max": max(v) if v else None}


def mem(pid):
    m = {}
    for line in open(f"/proc/{pid}/smaps_rollup"):
        parts = line.split()
        if len(parts) >= 3 and parts[0].rstrip(":") in ("Rss", "Anonymous", "AnonHugePages", "Swap", "Private_Dirty"):
            m[parts[0].rstrip(":") + "_kB"] = int(parts[1])
    for line in open(f"/proc/{pid}/status"):
        if line.startswith(("VmPTE", "VmRSS", "RssAnon", "VmSwap")):
            k, v = line.split(":", 1)
            m[k + "_kB"] = int(v.split()[0])
    try:
        m["thp_enabled"] = open("/sys/kernel/mm/transparent_hugepage/enabled").read().strip()
    except OSError:
        pass
    return m


def omp_clones(path, root, windows):
    """The clones of omp itself (any of its threads) after the prompt, by kind, the program the child execs and the
    call they fall in. `+filter`: the child installed a seccomp filter with a listener before its first exec."""
    origin = {}  # child id -> (id that cloned it, whether it is a thread)
    waiting = {}  # id -> the first half of an unfinished clone
    clones = []  # (time in ms, cloning id, kind, child)
    became, tracked = {}, set()
    for line in open(path, errors="replace"):
        m = re.match(r"(\d+)\s+(\d+\.\d+)\s+(.*)", line)
        if not m:
            continue
        who, at, rest = int(m.group(1)), float(m.group(2)) * 1000, m.group(3)
        e = re.match(r'execve\("((?:[^"\\]|\\.)*)"', rest)
        if e:
            became.setdefault(who, e.group(1))
            continue
        if rest.startswith("seccomp(") and "NEW_LISTENER" in rest:
            if who not in became:
                tracked.add(who)
            continue
        if re.match(r"(clone3?|vfork|fork)\(", rest):
            if "<unfinished" in rest:
                waiting[who] = (at, rest)
                continue
            text = rest
        elif re.match(r"<\.\.\. (clone3?|vfork|fork) resumed", rest) and who in waiting:
            at, text = waiting.pop(who)
            text += rest
        else:
            continue
        r = re.search(r"\)\s+= (\d+)", text)
        if not r:
            continue
        child = int(r.group(1))
        thread = "CLONE_THREAD" in text
        origin[child] = (who, thread)
        vm = "CLONE_VM" in text or text.startswith("vfork")
        vfork = "CLONE_VFORK" in text or text.startswith("vfork")
        clones.append((at, who, "thread" if thread else ("vfork" if vfork else "vm") if vm else "fork", child))

    def process(i):
        while i in origin and origin[i][1]:
            i = origin[i][0]
        return i

    by, forks = {}, 0
    for at, who, kind, child in clones:
        if process(who) != root or at < t_prompt:
            continue
        inside = next((n for s, e, n in windows if s <= at <= e), None)
        if kind == "thread":
            key = "thread"
        else:
            forks += kind == "fork"
            key = f"{kind}{'+filter' if child in tracked else ''} {became.get(child, 'no exec')} | {'in ' + inside if inside else 'outside a call'}"
        by[key] = by.get(key, 0) + 1
    known = sum(1 for _, who, _, _ in clones if process(who) == root)
    return {"by": dict(sorted(by.items())), "fork_total": forks, "clones_read": len(clones), "clones_of_omp": known}


code = 0
bash = []
t_prompt = float("inf")
try:
    filled = wait_until(lambda: next((r for r in records() if r["kind"] == "filled"), None), 900, "fill record")
    pid = omp_pid()
    out("memory", fill_ms=round(filled["ms"]), chunks=filled["chunks"], omp_pid=pid, **mem(pid))
    t_idle = time.time() * 1000
    time.sleep(3.0)
    t_prompt = time.time() * 1000
    idle_gaps = [r["ms"] for r in records() if r["kind"] == "gap" and t_idle <= r["at"] < t_prompt]
    out("idle", window_ms=round(t_prompt - t_idle), gaps_over_2ms=len(idle_gaps), max_gap_ms=round(max(idle_gaps), 1) if idle_gaps else 0)
    with cond:
        n0 = len(events)
    proc.stdin.write(json.dumps({"type": "prompt", "message": "FORK-MAIN: go", "id": "p1"}) + "\n")
    proc.stdin.flush()

    def ended():
        with cond:
            for e in events[n0:]:
                if e.get("type") == "response" and e.get("id") == "p1" and e.get("success") is False:
                    raise RuntimeError(f"prompt refused: {e}")
                if e.get("type") == "agent_end":
                    return True
        return False

    wait_until(ended, 1800, "agent_end")
    if mode == "sub4":
        # The task tool can return before its subagents end: wait until each of the four has had its calls.
        def subs_done():
            if not os.path.exists(stub_log):
                return False
            rounds = [json.loads(l) for l in open(stub_log) if l.strip()]
            return all(sum(1 for r in rounds if r["conv"] == f"sub{i}" and r["tool"] == "bash") >= calls for i in range(4))

        wait_until(subs_done, 1800, "four subagents' calls")
    t_end = time.time() * 1000
    time.sleep(0.5)
    recs = records()
    bash = [r for r in recs if r["kind"] == "call" and r["tool"] == "bash" and r["start"] >= t_prompt]
    gaps = [r for r in recs if r["kind"] == "gap" and t_prompt <= r["at"] <= t_end]
    per_call_gap = []
    for c in bash:
        inside = [g["ms"] for g in gaps if g["at"] < c["end"] and g["at"] + g["ms"] > c["start"]]
        per_call_gap.append(max(inside) if inside else 0.0)
    warm = 1 if mode == "serial" else 4
    out(
        "calls",
        call_ms=stats([c["ms"] for c in bash]),
        call_ms_without_first=stats([c["ms"] for c in sorted(bash, key=lambda c: c["start"])[warm:]]),
        concurrent_max=max((sum(1 for d in bash if d["start"] < c["end"] and d["end"] > c["start"]) for c in bash), default=0),
        timer_gap_in_call_ms=stats(per_call_gap),
        errors=sum(1 for c in bash if c.get("error")),
        pids=sorted({c["pid"] for c in bash}),
        run_ms=round(t_end - t_prompt),
        gaps_over_2ms=len(gaps),
        max_gap_ms=round(max((g["ms"] for g in gaps), default=0), 1),
        values_ms=[round(c["ms"], 1) for c in bash],
        gap_values_ms=[round(g, 1) for g in per_call_gap],
    )
    if commands:
        ordered = sorted(zip(bash, per_call_gap), key=lambda p: p[0]["start"])
        names = list(commands)
        by = {n: [(c["ms"], g) for i, (c, g) in enumerate(ordered) if names[i % len(names)] == n][1:] for n in names}
        out(
            "by_command",
            commands=commands,
            call_ms={n: stats([v[0] for v in vs]) for n, vs in by.items()},
            timer_gap_in_call_ms={n: stats([v[1] for v in vs]) for n, vs in by.items()},
            values_ms={n: [round(v[0], 1) for v in vs] for n, vs in by.items()},
        )
    others = sorted({r["tool"] for r in recs if r["kind"] == "call" and r["tool"] != "bash"})
    if others:
        out("other_tools", tools=others)
    if os.path.exists(stub_log):
        rounds = [json.loads(l) for l in open(stub_log) if l.strip()]
        out("stub", bash_round_trip_ms=stats([r["ms"] for r in rounds if r.get("tool") == "bash"]), conversations=sorted({r["conv"] for r in rounds}))
    out("memory_after", **mem(pid))
except Exception as error:  # report, then fail the step
    out("error", error=str(error)[-3000:])
    code = 1
finally:
    try:
        proc.stdin.close()
    except OSError:
        pass
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    stub.kill()
    stub.wait()
if use_strace and os.path.exists(strace_file):
    counts = {"fork": 0, "vfork": 0, "thread": 0, "other": 0}
    for line in open(strace_file):
        m = re.match(r"\d+\s+(\d+\.\d+)\s+(clone3?|vfork|fork)\((.*)", line)
        if not m or float(m.group(1)) * 1000 < t_prompt:
            continue
        name, rest = m.group(2), m.group(3)
        if "resumed" in rest:
            continue
        if name == "vfork" or "CLONE_VFORK" in rest:
            counts["vfork"] += 1
        elif "CLONE_THREAD" in rest:
            counts["thread"] += 1
        elif name == "fork" or "CLONE_VM" not in rest:
            counts["fork"] += 1
        else:
            counts["other"] += 1
    out("strace_after_prompt", **counts)
    ordered = sorted(bash, key=lambda c: c["start"]) if code == 0 else []
    names = list(commands) if commands else ["/bin/true"]
    out("strace_omp", **omp_clones(strace_file, pid, [(c["start"], c["end"], names[i % len(names)]) for i, c in enumerate(ordered)]))
out("exit", code=proc.returncode, base=base)
sys.exit(code)
