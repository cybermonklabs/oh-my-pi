"""
Priority check of a real omp program, in RPC mode, with its own HOME, no model call and no session store DSN.

usage: python3 -I check.py <omp binary> <label> [busy] [load] [calls]
  busy   number of busy loops (default 0)
  load   "foreign": the loops are python3 at nice 0 that this script starts (not omp);
         "omp": the loops are started through omp's own RPC `bash`, so they get the nice omp gives its tools
         (default "foreign")
  calls  timed calls per kind (default 30)

1. Nice values: an RPC `bash` command runs a Python program that starts 3 threads and a child process; it reports
   its own nice, each thread's, the child's, and its parent's. This script reads omp's own nice and each of its
   threads' before and after.
2. With busy = N > 0: omp and the N loops are pinned to one CPU (taskset; loops that omp starts inherit omp's CPU).
   The nice and CPU of each loop are read and printed. Then, `calls` times:
   - the whole RPC call of `/bin/true`, and of the builtin `:` (no process) as a baseline;
   - the time from sending the RPC call to the tool's first instruction: the tool is `/bin/date +%s.%N` (a
     process: `date` alone is a builtin of omp's shell and starts none), compared
     with this script's clock (CLOCK_REALTIME, ns steps);
   - the time from the tool's fork to its first command: `/bin/sh` reads /proc/uptime and its own start time
     (field 22 of /proc/self/stat), both in 10 ms steps.
   - the same two under `time`: `time /bin/true`, and `time /bin/date +%s.%N`.
   Without load: the peak memory that `time -l` reports for one 64 MiB block of dd.
   Then 5 cancels: `sleep 100`, abort_bash after 300 ms, time from the abort to the bash response.
Prints one JSON line per measurement, prefixed "[prio]".
"""
import json
import os
import re
import resource
import signal
import subprocess
import sys
import tempfile
import threading
import time

omp, label = sys.argv[1], sys.argv[2]
busy = int(sys.argv[3]) if len(sys.argv) > 3 else 0
load = sys.argv[4] if len(sys.argv) > 4 else "foreign"
calls = int(sys.argv[5]) if len(sys.argv) > 5 else 30
assert load in ("foreign", "omp"), load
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


def output_of(res) -> str:
    return (res.get("data") or {}).get("output", "") if res.get("success") else ""


def nice_of(path):
    with open(path) as f:
        text = f.read()
    return int(text[text.rindex(")") + 2 :].split()[16])


def omp_nices():
    # taskset execs omp in place: same pid.
    pid = proc.pid
    own = nice_of(f"/proc/{pid}/stat")
    threads = sorted({nice_of(f"/proc/{pid}/task/{t}/stat") for t in os.listdir(f"/proc/{pid}/task")})
    return {"omp": own, "omp_threads": threads}


def out(kind, **data):
    print("[prio] " + json.dumps({"label": label, "kind": kind, **data}), flush=True)


def stats(kind, values, **extra):
    s = sorted(values)
    pick = lambda q: s[min(len(s) - 1, int(q * len(s)))] if s else None
    out(kind, busy=busy, load=load, n=len(s), median=pick(0.5), p90=pick(0.9), max=s[-1] if s else None, values=values, **extra)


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

foreign_procs: list[subprocess.Popen] = []
marker = "prio-loop-" + os.path.basename(base)
omp_loops: list[int] = []


def start_omp_loops(n):
    # Started through omp's own shell: each loop is a child of the tool, so it gets the tool's nice and omp's CPU.
    # A background job outlives the RPC call in both programs (checked with `ps`). No setsid: where the shell already
    # gives a background job a session of its own, setsid forks and `$!` names a process that is gone.
    pids = os.path.join(tmp, "loops.pids")
    one = f"python3 -c 'while True: pass' {marker} </dev/null >/dev/null 2>&1 & echo $! >> {pids}"
    res = wait(send({"type": "bash", "command": "; ".join([one] * n)}))
    time.sleep(0.5)
    found = []
    for line in open(pids).read().split():
        pid = int(line)
        try:
            argv = open(f"/proc/{pid}/cmdline", "rb").read().split(b"\0")
        except FileNotFoundError:
            continue
        if marker.encode() in argv:
            found.append(pid)
    return res, found


def marked_loops():
    # Every process of this run's loops, found by the marker in its argv, so that none outlives the run.
    pids = []
    for d in os.listdir("/proc"):
        if d.isdigit():
            try:
                if marker.encode() in open(f"/proc/{d}/cmdline", "rb").read().split(b"\0"):
                    pids.append(int(d))
            except OSError:
                pass
    return pids


try:
    time.sleep(1.0)
    out("omp_before", **omp_nices())
    res = wait(send({"type": "bash", "command": PROBE}))
    output = output_of(res)
    probe = next((json.loads(l[6:]) for l in output.splitlines() if l.startswith("PROBE ")), None)
    if probe is not None:
        probe["omp_is_parent"] = probe["parent_pid"] == proc.pid
    out("tool_probe", success=res.get("success"), probe=probe, error=res.get("error"), output_tail=output[-300:] if probe is None else None)
    out("omp_after", **omp_nices())
    if not busy:
        # `time` measures the program it runs, not omp: about 64 MiB for one 64 MiB block of dd.
        res = wait(send({"type": "bash", "command": "time -l /bin/dd if=/dev/zero of=/dev/null bs=67108864 count=1"}))
        text = output_of(res)
        out(
            "time_peak_memory",
            success=res.get("success"),
            exit=(res.get("data") or {}).get("exitCode"),
            lines=[l.strip() for l in text.splitlines() if re.search(r"resident|rss|memory|maxrss", l, re.I)],
            output_tail=text[-900:],
            error=res.get("error"),
        )
        # Reference on the same machine, without omp: dd's own peak (ru_maxrss of the waited children, in KiB; no
        # other child of this script has ended yet).
        subprocess.run(["/bin/dd", "if=/dev/zero", "of=/dev/null", "bs=67108864", "count=1"], capture_output=True, check=True)
        out("reference_peak_memory_bytes", dd=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024)
    if busy:
        if load == "foreign":
            foreign_procs = [subprocess.Popen(["taskset", "-c", cpu, "python3", "-c", "while True: pass"]) for _ in range(busy)]
            loop_pids = [p.pid for p in foreign_procs]
            time.sleep(0.5)
        else:
            res, omp_loops = start_omp_loops(busy)
            loop_pids = omp_loops
            if len(omp_loops) != busy:
                out("loops_error", wanted=busy, found=len(omp_loops), success=res.get("success"), output_tail=output_of(res)[-300:])
                raise SystemExit(3)
        out(
            "loops",
            busy=busy,
            load=load,
            nice=[nice_of(f"/proc/{p}/stat") for p in loop_pids],
            cpus=[sorted(os.sched_getaffinity(p)) for p in loop_pids],
            omp_cpus=sorted(os.sched_getaffinity(proc.pid)),
            **omp_nices(),
        )
        tick = os.sysconf("SC_CLK_TCK")
        sh_probe = "/bin/sh -c 'read u _ < /proc/uptime; read -r s < /proc/self/stat; set -- $s; echo U $u ${22}'"
        true_ms, colon_ms, begins_ms, forked_ms, timed_true_ms, timed_begins_ms = [], [], [], [], [], []
        stamp = re.compile(r"^\d{9,11}\.\d{9}$")
        for _ in range(calls):
            t0 = time.monotonic()
            r = wait(send({"type": "bash", "command": "/bin/true"}))
            true_ms.append(round((time.monotonic() - t0) * 1000, 1))
            assert r.get("success"), r
            t0 = time.monotonic()
            r = wait(send({"type": "bash", "command": ":"}))
            colon_ms.append(round((time.monotonic() - t0) * 1000, 1))
            assert r.get("success"), r
            t0 = time.time()
            r = wait(send({"type": "bash", "command": "/bin/date +%s.%N"}))
            line = next((l for l in output_of(r).split() if stamp.match(l)), None)
            if line is not None:
                begins_ms.append(round((float(line) - t0) * 1000, 1))
            t0 = time.monotonic()
            r = wait(send({"type": "bash", "command": "time /bin/true"}))
            timed_true_ms.append(round((time.monotonic() - t0) * 1000, 1))
            t0 = time.time()
            r = wait(send({"type": "bash", "command": "time /bin/date +%s.%N"}))
            line = next((l for l in output_of(r).split() if stamp.match(l)), None)
            if line is not None:
                timed_begins_ms.append(round((float(line) - t0) * 1000, 1))
            r = wait(send({"type": "bash", "command": sh_probe}))
            line = next((l for l in output_of(r).splitlines() if l.startswith("U ")), None)
            if line is not None:
                _, u, ticks = line.split()
                forked_ms.append(round((float(u) - int(ticks) / tick) * 1000, 1))
        stats("true_whole_call_ms", true_ms)
        stats("colon_whole_call_ms", colon_ms)
        stats("tool_begins_ms", begins_ms, note="RPC call sent -> first instruction of the tool /bin/date (ns clock)")
        stats("fork_to_first_command_ms", forked_ms, note="tool's fork -> its first command (10 ms steps)")
        stats("time_true_whole_call_ms", timed_true_ms, note="`time /bin/true`")
        stats("time_tool_begins_ms", timed_begins_ms, note="RPC call sent -> first instruction of /bin/date under `time`")
        cancels = []
        for _ in range(5):
            rid = send({"type": "bash", "command": "sleep 100"})
            time.sleep(0.3)
            t0 = time.monotonic()
            wait(send({"type": "abort_bash"}))
            wait(rid, timeout=30)
            cancels.append(round((time.monotonic() - t0) * 1000, 1))
        stats("cancel_ms", cancels)
        out("loops_end", alive=sum(os.path.exists(f"/proc/{p}") for p in loop_pids), **omp_nices())
finally:
    for p in foreign_procs:
        p.kill()
    for p in foreign_procs:
        p.wait()
    for pid in sorted(set(omp_loops) | set(marked_loops())):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    proc.stdin.close()
    try:
        proc.wait(timeout=20)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    out("exit", code=proc.returncode)
