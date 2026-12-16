#!/usr/bin/env python3
"""A stand-in for a libtest binary, for libtest-bound.py's controls.

FAKE_SPEC names a JSON file: {"tests": {name: behaviour}, "segv_after": n?, "plain_lines": bool?,
"pids_file": path?}. Behaviours: "pass", "fail", "slow:S" (passes after S s), "hang" (never ends),
"lockhang" (takes the process's lock and never ends), "lock" (takes the lock, passes), "ignored",
"orphan" (passes, leaving a child that holds stdout open for 30 s), "split" (passes; a child's bytes
cut its result event in two on stdout, as a child writing to the same pipe can), "spawnhang"
(starts a `sleep 300` in a session of its own and, through a shell that exits at once, a
`sleep 300` left in the binary's process group, then never ends), "namehang" (starts a
`sleep 300` in the binary's process group whose name, the kernel's comm, is ODD, then never ends).
It reads the options libtest reads (--list --format terse, --exact, --skip, --ignored,
--include-ignored, --test-threads N, -Z unstable-options, --format json, --logfile PATH, filters),
writes the events libtest writes, one line per result to the logfile, and exits 0, or 101 when a
test failed. With segv_after it dies of SIGSEGV when it would start test number n. Each run appends
its arguments to FAKE_LOG. With pids_file, a run (not a --list) appends "binary <its pid>" to it,
spawnhang "child <pid>" and "orphan <pid>" as it starts each, namehang "odd <pid> <its comm in hex>"
once its process lives (or "odd-ended <pid> <its exit status>" if it ended by then), before
libtest's started event for the test (the runner's silence bound counts from that event), then
"odd-status <pid> <its exit status, -N for signal N>" when that process ends while the fake lives
(the fake, its parent, reaps it at once), or at once "odd-status-unread <pid> no-os.waitid" where
its Python has no os.waitid (macOS before Python 3.13: no status is read at all), and a test that
never ends "running <its name>" once libtest's started event for it is on stdout.
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

# A process name as /proc/PID/stat holds it: a space, a ")" and a byte that is no UTF-8, as
# pi-builtins' proc_snapshot tests name theirs (`p\377q`).
ODD = b"p) q\xff"

spec = json.load(open(os.environ["FAKE_SPEC"]))
tests = spec["tests"]
if os.environ.get("FAKE_LOG"):
    with open(os.environ["FAKE_LOG"], "a") as f:
        f.write(json.dumps(sys.argv[1:]) + "\n")
args = sys.argv[1:]
opts, filters, skips, flags, i = {}, [], [], set(), 0
while i < len(args):
    a = args[i]
    if a in ("--test-threads", "--format", "-Z", "--skip", "--logfile"):
        if a == "--skip":
            skips.append(args[i + 1])
        else:
            opts[a] = args[i + 1]
        i += 2
        continue
    if a.startswith("-"):
        flags.add(a)
    else:
        filters.append(a)
    i += 1
exact = "--exact" in flags


def matches(name, pat):
    return name == pat if exact else pat in name


names = sorted(tests)
if filters:
    names = [n for n in names if any(matches(n, p) for p in filters)]
names = [n for n in names if not any(matches(n, s) for s in skips)]
if "--ignored" in flags:
    names = [n for n in names if tests[n] == "ignored"]
if "--list" in flags:
    for n in names:
        print(f"{n}: test")
    sys.exit(0)
if opts.get("--format") != "json":
    for n in names:
        print(f"test {n} ... ok")
    sys.exit(0)
out = threading.Lock()
lock = threading.Lock()
log = open(opts["--logfile"], "a") if "--logfile" in opts else None
if log:
    # libtest's nightly answers --logfile so, on stderr, with no newline, before anything else.
    sys.stderr.write("warning: `--logfile` is deprecated")
    sys.stderr.flush()


def write(text):
    with out:
        sys.stdout.write(text)
        sys.stdout.flush()


def emit(ev):
    write(json.dumps(ev) + "\n")


def note(line):
    if spec.get("pids_file"):
        with open(spec["pids_file"], "a") as f:
            f.write(line + "\n")


def comm_of(pid):
    """pid's name (comm) as bytes, from /proc, or from ps where there is no /proc (macOS); None
    where neither reads it."""
    try:
        with open(f"/proc/{pid}/comm", "rb") as f:
            return f.read().rstrip(b"\n")
    except OSError:
        if os.path.isdir("/proc"):
            return None
    try:
        out = subprocess.run(["ps", "-o", "ucomm=", "-p", str(pid)], stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=30).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    return out.rstrip(b" \n") or None


def odd_child():
    """`sleep 300` in the binary's process group, named ODD: Linux names a process after the last
    part of the path exec ran, here a link of that name (argv stays `sleep 300`). Where the file
    system refuses that name (APFS takes only UTF-8), the link is `p) q`. Once exec has run and its
    name reads as the link's or sleep's (or 2 s have passed), notes "odd <pid> <its comm in hex, or
    ->" and returns the child if it lives, else notes "odd-ended <pid> <its exit status>". A thread
    waits for the live child to end and notes "odd-status <pid> <its exit status>" before it reaps
    it: the selftest's hook reads from it which signal ended the child, and a fake killed between
    the two leaves the child for a subreaper to read. Without os.waitid (macOS's Python before
    3.13) it notes "odd-status-unread <pid> no-os.waitid" instead and starts no thread: the child
    stays a zombie until the fake ends."""
    d = os.fsencode(tempfile.mkdtemp(prefix="fake-libtest."))
    sleep = os.fsencode(shutil.which("sleep"))
    link = os.path.join(d, ODD)
    try:
        os.symlink(sleep, link)
    except OSError:
        link = os.path.join(d, b"p) q")
        os.symlink(sleep, link)
    try:
        child = subprocess.Popen(["sleep", "300"], executable=link, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    finally:
        os.unlink(link)
        os.rmdir(d)
    for _ in range(40):
        comm = comm_of(child.pid)
        if comm in (os.path.basename(link), b"sleep"):
            break
        time.sleep(0.05)
    if child.poll() is None:
        note(f"odd {child.pid} {comm.hex() if comm else '-'}")

        if not hasattr(os, "waitid"):
            note(f"odd-status-unread {child.pid} no-os.waitid")
            return child

        def status():
            r = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
            killed = r.si_code in (os.CLD_KILLED, os.CLD_DUMPED)
            note(f"odd-status {child.pid} {-r.si_status if killed else r.si_status}")
            child.wait()

        threading.Thread(target=status, daemon=True).start()
        return child
    note(f"odd-ended {child.pid} {child.returncode}")
    return None


note(f"binary {os.getpid()}")
emit({"type": "suite", "event": "started", "test_count": len(names)})
results = {"ok": 0, "failed": 0, "ignored": 0}
gate = threading.Semaphore(int(opts.get("--test-threads", "4")))


def result(name, ev, t0, split=False):
    if log:
        log.write(f"{ev} {name}\n")
        log.flush()
    line = json.dumps({"type": "test", "name": name, "event": ev, "exec_time": round(time.monotonic() - t0, 3)})
    if split:
        write(line[:20] + "\na child's line\n" + line[20:] + "\n")
    else:
        write(line + "\n")
    results[ev] += 1
    gate.release()


def run(name):
    b = tests[name]
    t0 = time.monotonic()
    if b == "ignored" and "--ignored" not in flags and "--include-ignored" not in flags:
        return result(name, "ignored", t0)
    if b in ("hang", "lockhang", "spawnhang", "namehang"):
        if b == "lockhang":
            lock.acquire()
        if b == "spawnhang":
            child = subprocess.Popen(["sleep", "300"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
            note(f"child {child.pid}")
            orphan = subprocess.run(["sh", "-c", "sleep 300 >/dev/null 2>&1 & echo $!"], stdin=subprocess.DEVNULL,
                                    capture_output=True, text=True).stdout.strip()
            note(f"orphan {orphan}")
        note(f"running {name}")
        while True:
            time.sleep(3600)
    if b == "lock":
        with lock:
            time.sleep(0.2)
    if b.startswith("slow:"):
        time.sleep(float(b.split(":")[1]))
    if b == "orphan":
        subprocess.Popen(["sleep", "30"], stdout=sys.stdout, stderr=sys.stderr, start_new_session=True)
    result(name, "failed" if b == "fail" else "ok", t0, split=(b == "split"))


started = time.monotonic()
workers = []
for n, name in enumerate(names):
    gate.acquire()
    if spec.get("segv_after") is not None and n == spec["segv_after"]:
        os.kill(os.getpid(), signal.SIGSEGV)
    if spec.get("plain_lines"):
        write("a child's line\n")
    # namehang's process is running and noted before libtest's started event for its test, from
    # which the runner's silence bound counts. Every other test starts its processes after that
    # event, as a test does: spawnhang's child, in a session of its own, started before a write
    # that finds the runner gone would outlive the binary that this write then ends.
    if tests[name] == "namehang":
        odd_child()
    emit({"type": "test", "event": "started", "name": name})
    t = threading.Thread(target=run, args=(name,), daemon=True)
    t.start()
    workers.append(t)
for t in workers:
    t.join()
emit({"type": "suite", "event": "failed" if results["failed"] else "ok", "passed": results["ok"],
      "failed": results["failed"], "ignored": results["ignored"], "measured": 0,
      "filtered_out": len(tests) - len(names), "exec_time": round(time.monotonic() - started, 3)})
sys.exit(101 if results["failed"] else 0)
