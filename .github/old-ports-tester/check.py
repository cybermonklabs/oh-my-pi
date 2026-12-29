"""
Priority check of a real omp program, in RPC mode, with its own HOME, no model call and no session store DSN.

usage: python3 -I check.py <omp binary> <label> [busy]

1. Nice values: an RPC `bash` command runs a Python program that starts 3 threads and a child process; it reports
   its own nice, each thread's, the child's, and its parent's. This script reads omp's own nice and each of its
   threads' before and after.
2. With `busy` = N > 0: omp and N busy loops are pinned to one CPU (taskset). 15 RPC `bash` calls of `/bin/true`
   are timed, then 5 cancels: `sleep 100`, abort_bash after 300 ms, time from the abort to the bash response.
Prints one JSON line per measurement, prefixed "[prio]".
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time

omp, label = sys.argv[1], sys.argv[2]
busy = int(sys.argv[3]) if len(sys.argv) > 3 else 0
base = tempfile.mkdtemp(prefix=f"{label}.", dir=os.path.dirname(os.path.abspath(__file__)))
home = os.path.join(base, "home")
proj = os.path.join(base, "proj")
tmp = os.path.join(base, "tmp")
for d in (home, proj, tmp):
    os.makedirs(d)
env = {"PATH": os.environ["PATH"], "HOME": home, "TMPDIR": tmp, "LANG": "C.UTF-8", "TERM": "dumb", "USER": "legion", "ANTHROPIC_API_KEY": "sk-ant-tester-no-call"}
cpu = os.environ.get("PRIO_CPU", "1")
cmd = [omp, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-lsp"]
if not label.startswith("published"):
    cmd.append("--offline")
if busy:
    cmd = ["taskset", "-c", cpu, *cmd]
proc = subprocess.Popen(cmd, cwd=proj, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
responses: dict[str, dict] = {}
cond = threading.Condition()


def reader():
    for line in proc.stdout:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if msg.get("type") == "response" and msg.get("id") is not None:
            with cond:
                responses[msg["id"]] = msg
                cond.notify_all()


threading.Thread(target=reader, daemon=True).start()
errlines: list[str] = []
threading.Thread(target=lambda: errlines.extend(proc.stderr), daemon=True).start()
counter = 0


def send(obj) -> str:
    global counter
    counter += 1
    rid = f"r{counter}"
    proc.stdin.write(json.dumps({**obj, "id": rid}) + "\n")
    proc.stdin.flush()
    return rid


def wait(rid, timeout=120.0):
    end = time.monotonic() + timeout
    with cond:
        while rid not in responses:
            left = end - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"no response {rid}; stderr tail: {''.join(errlines)[-800:]}")
            cond.wait(left)
        return responses[rid]


def nice_of(path):
    with open(path) as f:
        text = f.read()
    return int(text[text.rindex(")") + 2 :].split()[16])


def omp_pid():
    if not busy:
        return proc.pid
    # taskset execs omp in place: same pid.
    return proc.pid


def omp_nices():
    pid = omp_pid()
    own = nice_of(f"/proc/{pid}/stat")
    threads = sorted({nice_of(f"/proc/{pid}/task/{t}/stat") for t in os.listdir(f"/proc/{pid}/task")})
    return {"omp": own, "omp_threads": threads}


def out(kind, **data):
    print("[prio] " + json.dumps({"label": label, "kind": kind, **data}), flush=True)


PROBE = r"""python3 - <<'PY'
import os, subprocess, threading, time, json
def ni(p):
    t = open(p).read(); return int(t[t.rindex(")") + 2:].split()[16])
ev = threading.Event()
ts = [threading.Thread(target=ev.wait) for _ in range(3)]
[t.start() for t in ts]
time.sleep(0.05)
threads = sorted({ni(f"/proc/self/task/{t}/stat") for t in os.listdir("/proc/self/task")})
child = subprocess.run(["sh", "-c", "cat /proc/self/stat"], capture_output=True, text=True).stdout
c = int(child[child.rindex(")") + 2:].split()[16])
ppid = os.getppid()
print("PROBE " + json.dumps({"self": ni("/proc/self/stat"), "threads": threads, "child": c, "parent_pid": ppid, "parent": ni(f"/proc/{ppid}/stat"), "omp_is_parent": False}))
ev.set()
PY"""

busy_procs = []
try:
    time.sleep(1.0)
    out("omp_before", **omp_nices())
    rid = send({"type": "bash", "command": PROBE})
    res = wait(rid)
    output = (res.get("data") or {}).get("output", "") if res.get("success") else ""
    probe = next((json.loads(l[6:]) for l in output.splitlines() if l.startswith("PROBE ")), None)
    if probe is not None:
        probe["omp_is_parent"] = probe["parent_pid"] == omp_pid()
    out("tool_probe", success=res.get("success"), probe=probe, error=res.get("error"), output_tail=output[-300:] if probe is None else None)
    out("omp_after", **omp_nices())
    if busy:
        busy_procs = [
            subprocess.Popen(["taskset", "-c", cpu, "python3", "-c", "while True: pass"]) for _ in range(busy)
        ]
        time.sleep(0.5)
        # The tool's first command reads the boot clock and its own start time (fork, in 1/100 s since boot): the
        # time from the RPC call to the tool's first command, and from the tool's fork to its first command.
        probe = "/bin/sh -c 'read u _ < /proc/uptime; read -r s < /proc/self/stat; set -- $s; echo U $u ${22}'"
        begins, forked, whole, builtin = [], [], [], []
        for _ in range(12):
            t0 = time.clock_gettime(time.CLOCK_BOOTTIME)
            r = wait(send({"type": "bash", "command": probe}))
            whole.append(round((time.clock_gettime(time.CLOCK_BOOTTIME) - t0) * 1000, 1))
            assert r.get("success"), r
            line = next((l for l in (r.get("data") or {}).get("output", "").splitlines() if l.startswith("U ")), None)
            if line is not None:
                _, u, ticks = line.split()
                begins.append(round((float(u) - t0) * 1000, 1))
                forked.append(round((float(u) - int(ticks) / os.sysconf("SC_CLK_TCK")) * 1000, 1))
            t0 = time.monotonic()
            r = wait(send({"type": "bash", "command": ":"}))
            builtin.append(round((time.monotonic() - t0) * 1000, 1))
        med = lambda v: sorted(v)[len(v) // 2] if v else None
        out("tool_begins_ms", busy=busy, note="RPC call sent -> tool's first command (uptime has 10 ms steps)", values=begins, max=max(begins, default=None), median=med(begins))
        out("fork_to_first_command_ms", busy=busy, note="tool's fork -> its first command (10 ms steps)", values=forked, max=max(forked, default=None), median=med(forked))
        out("whole_call_ms", busy=busy, values=whole, max=max(whole), median=med(whole))
        out("builtin_colon_ms", busy=busy, values=builtin, max=max(builtin), median=med(builtin))
        cancels = []
        for _ in range(5):
            rid = send({"type": "bash", "command": "sleep 100"})
            time.sleep(0.3)
            t0 = time.monotonic()
            wait(send({"type": "abort_bash"}))
            wait(rid, timeout=30)
            cancels.append(round((time.monotonic() - t0) * 1000, 1))
        out("cancel_ms", busy=busy, values=cancels, max=max(cancels))
finally:
    for p in busy_procs:
        p.kill()
    for p in busy_procs:
        p.wait()
    proc.stdin.close()
    try:
        proc.wait(timeout=20)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    out("exit", code=proc.returncode)
