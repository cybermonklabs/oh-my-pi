#!/usr/bin/env python3
"""Controls of libtest-bound.py, against fake-libtest.py: each case states the run it expects.

    libtest-bound-selftest.py [RUNNER] [--config PATH]

RUNNER defaults to libtest-bound.py beside this file. With --config (the tree's
.config/nextest.toml), the runner's config reader must read that file as tomllib does, where
this Python has tomllib. Prints one line per case and "SELFTEST <n> of <m> cases as expected";
exits 1 unless every case is. A copy of the runner with one of its features taken out must fail
that feature's case (the cells member's plants).
"""
import importlib.util
import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

here = os.path.dirname(os.path.abspath(__file__))
argv = sys.argv[1:]
tree_config = None
if "--config" in argv:
    i = argv.index("--config")
    tree_config = argv[i + 1]
    del argv[i:i + 2]
runner = os.path.abspath(argv[0]) if argv else os.path.join(here, "..", "libtest-bound.py")
fake = os.path.join(here, "fake-libtest.py")
JSON = ["-Z", "unstable-options", "--format", "json"]
ODD = b"p) q\xff"  # fake-libtest.py's process name: a space, a ")" and a byte that is no UTF-8

# The runner with hooks a case sets in the environment, so that a case acts at a point of the
# runner's run (a file the hook makes), not after a guessed time. A hook makes its file ENTERED,
# then waits until the file WAIT exists (and holds the text _TEXT, when given; texts joined by "|"
# must each be there), at most SECS s (default 20; WAIT "-": SECS s):
#   HOOK_TABLE_ENTERED, _WAIT, _TEXT, _SECS: at the runner's first read of the process table (stop()),
#     or at the read that HOOK_TABLE_READ counts.
#   HOOK_GUARD_SECS: the guard's first read waits that long, as a host with a large process table
#     makes it wait (about 1 s for 24,000 processes).
#   HOOK_GUARD_READ_ENTERED, _WAIT, _TEXT, _SECS: once the guard has made its first read, before it acts
#     on what it read.
#   HOOK_GUARD_AGAIN_SECS: the guard's second read waits that long.
#   HOOK_KILL_ENTERED, _WAIT, _TEXT, _SECS: before the guard's first SIGKILL.
#   HOOK_END_AT_KILL: the runner ends, by SIGKILL, right after it has sent that many.
#   HOOK_CLOSE_ENTERED, _WAIT, _TEXT, _SECS: at the runner's first Binary.close(), its decision,
#     before close() does anything.
#   HOOK_QUIET_FILE: at that first close(), the file gets how long libtest had reported nothing, on
#     the runner's clock (the silence that made the decision).
#   HOOK_LOG_ENTERED, _WAIT, _TEXT, _SECS: at the first read of the --logfile within Binary.close(),
#     after it has read the pipe's bytes.
#   HOOK_READ_ENTERED, _WAIT, _TEXT, _SECS: at the first read of the pipe within Binary.close(),
#     after it has measured how many bytes the pipe holds.
#   HOOK_TAIL_ENTERED, _WAIT, _TEXT, _SECS: at the runner's first wait for the newline of the
#     --logfile's last line (Binary.wait_tail), before it waits.
#   HOOK_CLOSED_MAKE: the file is made once the runner's first Binary.close() has returned.
#   HOOK_CLOSED_LOG: the file gets a line `deciding` as each Binary.close() of the runner's begins,
#     and `closed` once it has returned.
#   HOOK_AWAIT_GROWN: the second Binary.close() first waits until HOOK_CLOSED_LOG's file has the line
#     `grew 1` (fake-libtest.py's loggrow writes it after the byte), at most 20 s.
#   HOOK_UNREAD_AT_EXIT: the runner reads none of the binary's output until the binary has exited and
#     Binary.finish() has begun; in finish() the runner's clock reads true once (finish()'s deadline
#     for a child holding the pipe is taken from it), then HOOK_UNREAD_AT_EXIT s further on: the bytes
#     the binary wrote are all still in the pipe, and that deadline has passed at the next reading.
#   HOOK_CLOCK_FILE, _TEXT, _JUMP: the runner's clock stands still until the runner has taken the
#     run's start (t0, the clock's first reading after the binary started, which reads the still
#     clock) and the file holds the text (texts joined by "|": each), then stands HOOK_CLOCK_JUMP s
#     (default 30) further on; a bound or budget passes only so. The default passes the cases' 5 s run
#     budget and none of their 60 s bounds (long.toml), so the budget is what passes, whichever of the
#     two the runner checks first after the jump. A marker the binary writes can come before t0: the
#     jump still comes after it.
#   HOOK_CLOCK_T0, _JUMP: the same, the clock jumping as soon as the runner has taken t0.
#   HOOK_CLOCK_STEP: each reading of the runner's clock stands that many seconds after the last.
#   HOOK_HOST_FILE: the file gets a line `<pid> <kind> <event> <time>` (the runner process's own
#     clock, which a hooked runner clock does not change) for each step of the runner that the host
#     schedules, not the runner: "list start"/"list end" around each run of the binary's --list,
#     "table start"/"table end" around each read of the process table, "binary start" as the binary
#     is started and "binary end" when its first bytes are read, "wait start"/"wait end" around each
#     of the runner's waits for the binary's output (select()), with "waitfor <s>" before each, the
#     timeout that wait asks for. And "runner boot" once the runner is loaded, "runner decide" as each
#     Binary.close() begins, "runner gone" once Binary.finish() has the binary's exit status, "runner
#     end" once the runner's main() has returned. host_marks() and own_time() read it: the runner's
#     own time between two marks is the time not spent in a host step.
#   HOOK_CONTROLLED_TABLE: the runner's process table is a snapshot of its own tree, taken once in the
#     runner after the guard and the binary have started and before the runner's loop begins, so
#     before either stop: os.listdir("/proc") in the runner then gives those pids, and the runner's
#     code reads each one's live /proc/<pid>/stat as ever. A read of the table so does not grow with
#     the host's process count, and the search for the tree runs before the stop, not in it. The tree
#     is found through /proc/<pid>/task/<tid>/children where the kernel has that file, else (a kernel
#     built without CONFIG_PROC_CHILDREN, as our agent pods run) by the parent field of each
#     /proc/<pid>/stat. The file, made only then (the record written whole beside it and renamed into
#     place, with "snapshot end" marked just before the rename), gets the line `snapshot <children or stat>
#     runner=<pid> binary=<pid> group=<pid> guard=<pid> <each pid>` (the names are the hook's own
#     reading, for the reader: tree_check() takes the pids it wants from elsewhere), or `snapshot
#     none` where /proc cannot be read (macOS): there a listing fails as listing /proc does, and the
#     runner reads its table from ps, as ever. A process born after the snapshot is not listed: the
#     timed cases' binaries start none.
#   HOOK_CHILDREN_ABSENT: the controlled table acts as if the kernel had no children file: the
#     /proc/<pid>/stat walk, on any kernel.
#   HOOK_SNAPSHOT_SECS: the controlled table's snapshot takes that much longer, as a slow search on a
#     busy host makes it.
#   HOOK_PROC_ABSENT: the controlled table acts as if /proc could not be read (macOS): the snapshot is
#     "none", and each listing of /proc by the runner fails as it does there (marked "proc refused"),
#     so the runner reads its table from ps; each of its reads of the table then marks "table held"
#     or "table missed", as the table it got holds the binary's pid or not.
#   HOOK_EXTRA_SNAPSHOT_MARK: the runner marks "snapshot end" once more, at its start (with
#     HOOK_HOST_FILE): a mark that stands for no snapshot.
#   HOOK_EXIT_SECS: once "runner end" is marked, the runner's interpreter takes that long to exit (an
#     atexit callback), as a slow flush or finalizer would.
#   HOOK_WATCH_PIDS, HOOK_WATCH_FILE: at the entry of the runner's first stop() (not the guard's),
#     the file gets "alive <pid> <comm in hex>" when the process the fake noted in its pids file as
#     "odd <pid> <comm in hex>" lives (no zombie) with that comm, else "not-alive <pid> <comm in hex
#     or -> <state, or -, or the reading that failed>". While that stop() runs, the hook records
#     each os.kill() and os.killpg() it calls, and whether the call succeeded; just before each
#     call aimed at that process (its pid or its group, as read at the entry) it reads the
#     process's state, and only its state: the name is read once, at the entry. Once stop()
#     returns, the hook waits up to 5 s for that process to be gone
#     (none, or a zombie) and for how it ended: its exit status as the fake, its parent, read it
#     ("odd-status <pid> <status>" in the pids file), or as the hook's own waitid() read it once
#     the process became the runner's child (on Linux the hook makes the runner a subreaper at the
#     entry, so the process becomes its child when the fake ends first). A call counts only if it
#     succeeded and the process was alive, no zombie, just before it: the kernel reports success
#     for a signal to a zombie, so a matching signal alone does not show who sent it. The file then
#     gets "not-killed <pid> <each call> dead-before-first-call:<state>" when the process was a
#     zombie or gone before the first call aimed at it (someone else ended it); "unjudged <pid>
#     could not read the child's status: subreaper refused" on Linux where prctl failed and no
#     status was read; "killed <pid>" when the process died of a signal that a call which counts
#     sent. Where no status could be read and the system has no subreaper (macOS: the fake ended
#     first, or its Python has no os.waitid), it gets "killed-unread <pid>" if a call that counts
#     sent SIGKILL, the signal the runner sends: another signal (SIGIO, which macOS ignores) plus
#     an outside kill would read as the runner's otherwise.
#     Else it gets "not-killed <pid> <each call> ended:<signal:N, exit:N or unread>": a call that
#     failed (ESRCH, the process already reaped), a signal that does not kill, or a process that
#     ended for any other reason (an outside signal) reads "not-killed". Each call reads
#     "pid:<pid>" or "group:<group>", then ":<signal>:<ok or errno>:<state just before, or ->".
#     Then "gone <pid>" when that process is gone within the 5 s, else "running <pid> <state, or
#     the reading that failed>".
#     hooked-runner.py RUNNER RUNNER-ARGUMENTS...
HOOKED_RUNNER = """\
import errno, importlib.util, os, signal, subprocess, sys, threading, time, types
spec = importlib.util.spec_from_file_location("libtest_bound", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
env, me = os.environ, os.getpid()
# The real calls: the hook wraps os.kill and os.killpg while the runner's stop() runs, and its own
# readings (process()) go around the wrapper.
real_kill, real_killpg = os.kill, os.killpg


def holds(path, text):
    try:
        with open(path) as f:
            got = f.read()
    except OSError:
        return False
    return all(t in got for t in text.split("|"))


def process(pid, name=True):
    # (its state, its comm in hex) as /proc, or ps where there is no /proc (macOS), shows pid; None
    # where no process has it. The comm is read as fake-libtest.py's comm_of() reads it, and only
    # with name: else it reads "-", so a failed name reading cannot fail a state reading. A zombie
    # reads ("Z", "-"): its name is not read. A ps that hangs past 30 s, exits nonzero or prints no
    # state is a reading that failed, ("ps-timed-out" or "ps-failed", "-"), never absence: no
    # process has pid only where ps prints no state and kill(pid, 0) then finds no pid either.
    try:
        with open(f"/proc/{pid}/stat", "rb") as f:
            stat = f.read()
        comm = b""
        if name:
            with open(f"/proc/{pid}/comm", "rb") as f:
                comm = f.read().rstrip(b"\\n")
        return stat[stat.rfind(b")") + 2:][:1].decode("ascii", "replace"), comm.hex() if name else "-"
    except FileNotFoundError:
        if os.path.isdir("/proc"):
            return None
    except OSError:
        return None

    def ps(field):
        # Its output, or None where ps exited nonzero or printed nothing.
        p = subprocess.run(["ps", "-o", f"{field}=", "-p", str(pid)], stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=30)
        out = p.stdout.strip(b" \\n")
        return out if p.returncode == 0 and out else None

    try:
        state = ps("stat")
        if state is None:
            try:
                real_kill(pid, 0)
            except ProcessLookupError:
                return None
            except OSError:
                pass
            return "ps-failed", "-"
        if state[:1] == b"Z":
            return "Z", "-"
        comm = ps("ucomm") if name else b""
    except subprocess.TimeoutExpired:
        return "ps-timed-out", "-"
    except (OSError, subprocess.SubprocessError):
        return "ps-failed", "-"
    if comm is None:
        return "ps-failed", "-"
    return state[:1].decode("ascii", "replace"), comm.hex() if name else "-"


def noted(path):
    try:
        for line in open(path):
            f = line.split()
            if len(f) == 3 and f[0] == "odd" and f[1].isdigit():
                return int(f[1]), f[2]
    except OSError:
        pass
    return None, None


def subreaper():
    # Linux only: the runner becomes the parent of each orphan below it (PR_SET_CHILD_SUBREAPER), so
    # the hook's waitid() reads how the process ended when the fake, its parent, ends first. False
    # where prctl fails.
    try:
        import ctypes
        return ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
    except (OSError, AttributeError):
        return False


def reap(pid, out, done):
    # Once pid is this process's child (it was reparented here) and has ended, reaps it and appends
    # ("signal", N) or ("exit", N) to out.
    while not done.is_set():
        try:
            r = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG)
        except ChildProcessError:
            r = None
        except OSError:
            return
        if r is not None:
            out.append(("signal" if r.si_code in (os.CLD_KILLED, os.CLD_DUMPED) else "exit", r.si_status))
            return
        time.sleep(0.005)


def ended(pid, reaped):
    # How pid ended, ("signal", N) or ("exit", N): as the hook's waitid() read it, or as the fake (its
    # parent) noted it, "odd-status <pid> <status as Popen gives it, -N for signal N>"; None unread.
    if reaped:
        return reaped[0]
    try:
        for line in open(env["HOOK_WATCH_PIDS"]):
            f = line.split()
            if len(f) == 3 and f[0] == "odd-status" and f[1] == str(pid):
                code = int(f[2])
                return ("signal", -code) if code < 0 else ("exit", code)
    except (OSError, ValueError):
        pass
    return None


def hook(name):
    entered = env[f"HOOK_{name}_ENTERED"]
    wait_for, text = env.get(f"HOOK_{name}_WAIT", "-"), env.get(f"HOOK_{name}_TEXT", "")
    open(entered, "w").close()
    end = time.monotonic() + float(env.get(f"HOOK_{name}_SECS", "20"))
    while time.monotonic() < end and not (wait_for != "-" and holds(wait_for, text)):
        time.sleep(0.02)


if any(env.get(f"HOOK_{n}") for n in ("TABLE_ENTERED", "GUARD_SECS", "GUARD_READ_ENTERED", "GUARD_AGAIN_SECS")):
    real_table, reads = mod.proc_table, [0]

    def table():
        reads[0] += 1
        if os.getpid() != me:
            if reads[0] == 1:
                time.sleep(float(env.get("HOOK_GUARD_SECS", "0")))
                if env.get("HOOK_GUARD_READ_ENTERED"):
                    read = real_table()
                    hook("GUARD_READ")
                    return read
            elif reads[0] == 2:
                time.sleep(float(env.get("HOOK_GUARD_AGAIN_SECS", "0")))
        elif env.get("HOOK_TABLE_ENTERED") and reads[0] == int(env.get("HOOK_TABLE_READ", "1")):
            hook("TABLE")
        return real_table()

    mod.proc_table = table
if env.get("HOOK_KILL_ENTERED") or env.get("HOOK_END_AT_KILL"):
    kills = [0]

    def kill_k(pid, sig):
        kills[0] += sig == signal.SIGKILL
        if os.getpid() != me and sig == signal.SIGKILL and kills[0] == 1 and env.get("HOOK_KILL_ENTERED"):
            hook("KILL")
        real_kill(pid, sig)
        if os.getpid() == me and str(kills[0]) == env.get("HOOK_END_AT_KILL"):
            real_kill(me, signal.SIGKILL)

    os.kill = kill_k
if any(env.get(f"HOOK_{n}") for n in ("CLOSE_ENTERED", "QUIET_FILE", "LOG_ENTERED", "READ_ENTERED",
                                      "CLOSED_MAKE", "CLOSED_LOG")) and hasattr(mod.Binary, "close"):
    real_close, real_log, real_read = mod.Binary.close, mod.Binary.read_log, mod.Binary.read
    first_close, first_log, first_read, closing, closes = [1], [1], [1], [], [0]

    def close(self, *args, **kwargs):
        closes[0] += 1
        if env.get("HOOK_AWAIT_GROWN") and closes[0] == 2:
            end = time.monotonic() + 20
            while time.monotonic() < end and "grew 1" not in open(env["HOOK_CLOSED_LOG"]).read().split("\\n"):
                time.sleep(0.02)
        if env.get("HOOK_CLOSED_LOG"):
            with open(env["HOOK_CLOSED_LOG"], "a") as f:
                f.write("deciding\\n")
        first = bool(first_close)
        if first_close:
            first_close.clear()
            if env.get("HOOK_QUIET_FILE"):
                with open(env["HOOK_QUIET_FILE"], "w") as f:
                    f.write(repr(mod.time.monotonic() - self.last))
            if env.get("HOOK_CLOSE_ENTERED"):
                hook("CLOSE")
        closing.append(1)
        try:
            held = real_close(self, *args, **kwargs)
        finally:
            closing.pop()
        if first and env.get("HOOK_CLOSED_MAKE"):
            open(env["HOOK_CLOSED_MAKE"], "w").close()
        if env.get("HOOK_CLOSED_LOG"):
            with open(env["HOOK_CLOSED_LOG"], "a") as f:
                f.write("closed\\n")
        return held

    def read_log(self, *args, **kwargs):
        if closing and first_log and env.get("HOOK_LOG_ENTERED"):
            first_log.clear()
            hook("LOG")
        return real_log(self, *args, **kwargs)

    def read(self, *args, **kwargs):
        if closing and first_read and env.get("HOOK_READ_ENTERED"):
            first_read.clear()
            hook("READ")
        return real_read(self, *args, **kwargs)

    mod.Binary.close, mod.Binary.read_log, mod.Binary.read = close, read_log, read
if env.get("HOOK_HOST_FILE"):
    def mark(kind, event):
        with open(env["HOOK_HOST_FILE"], "a") as f:
            f.write(f"{os.getpid()} {kind} {event} {time.monotonic():.6f}\\n")

    def timed(kind, real):
        def call(*args, **kwargs):
            mark(kind, "start")
            try:
                return real(*args, **kwargs)
            finally:
                mark(kind, "end")
        return call

    mark("runner", "boot")
    if env.get("HOOK_EXTRA_SNAPSHOT_MARK"):
        mark("snapshot", "end")
    mod.listed, mod.proc_table = timed("list", mod.listed), timed("table", mod.proc_table)
    # The runner's waits for the binary's output: its select() calls, the module's. Each also marks the
    # timeout it asks for ("waitfor <s>"), which is the runner's own choice, not the binary's pace.
    timed_select = timed("wait", mod.select.select)

    def select_h(rlist, wlist, xlist, timeout=None):
        mark("waitfor", f"{timeout}")
        return timed_select(rlist, wlist, xlist, timeout)

    mod.select = type("Select", (), {"select": staticmethod(select_h)})
    real_init_h, real_read_h, real_finish_h = mod.Binary.__init__, mod.Binary.read, mod.Binary.finish
    real_close_h = getattr(mod.Binary, "close", None)  # an older runner (0bd54fda) has no close()
    first_data = [1]

    def init_h(self, *args, **kwargs):
        mark("binary", "start")
        real_init_h(self, *args, **kwargs)

    def read_h(self, *args, **kwargs):
        got = real_read_h(self, *args, **kwargs)
        if got and first_data:
            first_data.clear()
            mark("binary", "end")
        return got

    def close_h(self, *args, **kwargs):
        mark("runner", "decide")
        return real_close_h(self, *args, **kwargs)

    def finish_h(self):
        self.proc.wait()
        mark("runner", "gone")
        return real_finish_h(self)

    mod.Binary.__init__, mod.Binary.read, mod.Binary.finish = init_h, read_h, finish_h
    if real_close_h is not None:
        mod.Binary.close = close_h
if env.get("HOOK_CONTROLLED_TABLE"):
    # The process table the runner reads is a snapshot of its own tree, taken once in the runner as
    # soon as the binary has started (the guard and its group's leader started before it), before the
    # runner's loop begins: so before SIGTERM can come (the cases wait for the snapshot) and before a
    # silence can pass. os.listdir("/proc") in the runner then gives those pids, and the runner's own
    # code reads each one's live /proc/<pid>/stat as ever. Reading the table so does not grow with what
    # else the machine runs, and the search, which without the children file reads every
    # /proc/<pid>/stat on the host, is not part of either stop. Where /proc cannot be read (macOS) the
    # snapshot is "none", a listing fails as listing /proc does there, and the runner reads its table
    # from ps, as ever. In another process (the guard) or before the snapshot, and for every other
    # call, os answers.
    real_os = os

    def children_file():
        # Whether the kernel has /proc/<pid>/task/<tid>/children (CONFIG_PROC_CHILDREN), read for the
        # calling process (the runner, or the guard forked from it): our agent pods' kernel has not.
        q = real_os.getpid()
        return not env.get("HOOK_CHILDREN_ABSENT") and real_os.path.exists(f"/proc/{q}/task/{q}/children")

    def kids_by_stat():
        # {ppid: [pid]} from each /proc/<pid>/stat: the parent is the second field after the name's
        # last ")", as the runner's proc_table() reads it.
        kids = {}
        for e in real_os.listdir("/proc"):
            if e.isdigit():
                try:
                    with open(f"/proc/{e}/stat", "rb") as f:
                        s = f.read()
                except OSError:
                    continue
                rest = s[s.rfind(b")") + 2:].split()
                if len(rest) > 1 and rest[1].isdigit():
                    kids.setdefault(int(rest[1]), []).append(int(e))
        return kids

    def tree():
        how = "children" if children_file() else "stat"
        kids = kids_by_stat() if how == "stat" else None
        found, todo = [], [real_os.getpid()]
        while todo:
            q = todo.pop()
            found.append(q)
            if kids is not None:
                todo += kids.get(q, [])
                continue
            try:
                for tid in real_os.listdir(f"/proc/{q}/task"):
                    with open(f"/proc/{q}/task/{tid}/children") as f:
                        todo += [int(c) for c in f.read().split()]
            except OSError:
                pass
        return found, how

    snapshot = []
    binaries = []  # the binary's pid, once started

    def publish(path, line):
        # The record is written whole beside the file, then renamed into place: the file the fixture
        # waits for (start_after) holds the whole record from the moment it exists, and what the
        # binary saw there (start_seen) must be that record (silence_run's "ordered"). The snapshot's
        # end is marked just before the rename, so a report the binary makes after it is later.
        with open(path + ".part", "w") as f:
            f.write(line)
        if env.get("HOOK_HOST_FILE"):
            mark("snapshot", "end")
        real_os.replace(path + ".part", path)

    def take_snapshot(binary, group):
        path = env["HOOK_CONTROLLED_TABLE"]
        try:
            # Whether /proc can be read, without listing it (macOS has none).
            if env.get("HOOK_PROC_ABSENT"):
                raise OSError("HOOK_PROC_ABSENT")
            real_os.close(real_os.open("/proc", real_os.O_RDONLY | getattr(real_os, "O_DIRECTORY", 0)))
        except OSError:
            # No snapshot to take (macOS: the runner reads ps), but its end is marked all the same.
            publish(path, "snapshot none\\n")
            return
        time.sleep(float(env.get("HOOK_SNAPSHOT_SECS", "0")))
        pids, how = tree()
        try:
            # The guard: the parent of the binary's group's leader.
            with open(f"/proc/{group}/stat", "rb") as f:
                s = f.read()
            guard = int(s[s.rfind(b")") + 2:].split()[1])
        except (OSError, ValueError, IndexError):
            guard = 0
        snapshot.append([str(q) for q in pids])
        publish(path, f"snapshot {how} runner={me} binary={binary} group={group} guard={guard} "
                      f"{' '.join(snapshot[0])}\\n")

    real_init_c = mod.Binary.__init__
    taken = []  # the snapshot is tried once, also where it is "none" (snapshot then stays empty)

    def init_c(self, *args, **kwargs):
        real_init_c(self, *args, **kwargs)
        if real_os.getpid() == me and not taken:
            taken.append(1)
            binaries.append(self.proc.pid)
            take_snapshot(self.proc.pid, getattr(self, "pgid", 0))

    def listdir_c(path="."):
        if path == "/proc" and real_os.getpid() == me and env.get("HOOK_PROC_ABSENT"):
            # As listing /proc fails on macOS: the runner reads its table from ps (proc_table()).
            if env.get("HOOK_HOST_FILE"):
                mark("proc", "refused")
            raise FileNotFoundError(2, "No such file or directory", "/proc")
        if path != "/proc" or real_os.getpid() != me or not snapshot:
            return real_os.listdir(path)
        return list(snapshot[0])

    if env.get("HOOK_PROC_ABSENT") and env.get("HOOK_HOST_FILE"):
        # Each of the runner's reads of the table marks whether the table it got holds the binary.
        real_table_c = mod.proc_table

        def table_c():
            table = real_table_c()
            if real_os.getpid() == me:
                mark("table", "held" if binaries and binaries[0] in table else "missed")
            return table

        mod.proc_table = table_c
    mod.Binary.__init__ = init_c
    controlled = types.ModuleType("os")
    controlled.__getattr__ = lambda name: getattr(real_os, name)
    controlled.listdir = listdir_c
    mod.os = controlled
if env.get("HOOK_UNREAD_AT_EXIT") and hasattr(mod.Binary, "finish"):
    real_read_u, real_finish_u, finishing = mod.Binary.read, mod.Binary.finish, []

    def read_u(self, *args, **kwargs):
        if not finishing:
            time.sleep(0.01)
            return 0
        return real_read_u(self, *args, **kwargs)

    def finish_u(self):
        self.proc.wait()
        base = mod.time

        class Late:
            sleep = staticmethod(time.sleep)

            @staticmethod
            def monotonic():
                readings.append(1)
                return base.monotonic() + (float(env["HOOK_UNREAD_AT_EXIT"]) if len(readings) > 1 else 0)

        readings = []

        mod.time = Late
        finishing.append(1)
        return real_finish_u(self)

    mod.Binary.read, mod.Binary.finish = read_u, finish_u
if env.get("HOOK_TAIL_ENTERED") and hasattr(mod.Binary, "wait_tail"):
    real_wait_tail, first_tail = mod.Binary.wait_tail, [1]

    def wait_tail(self):
        if first_tail:
            first_tail.clear()
            hook("TAIL")
        return real_wait_tail(self)

    mod.Binary.wait_tail = wait_tail
if env.get("HOOK_CLOCK_FILE") or env.get("HOOK_CLOCK_T0") or env.get("HOOK_CLOCK_STEP"):
    still, t0, steps = time.monotonic(), [], [0]
    real_init = mod.Binary.__init__

    def init(self, *args, **kwargs):
        real_init(self, *args, **kwargs)
        t0.append("next")

    mod.Binary.__init__ = init

    class Clock:
        sleep = staticmethod(time.sleep)

        @staticmethod
        def monotonic():
            if env.get("HOOK_CLOCK_STEP"):
                steps[0] += 1
                return still + steps[0] * float(env["HOOK_CLOCK_STEP"])
            if t0 == ["next"]:  # the runner takes t0: it reads the still clock
                t0[0] = "taken"
                return still
            jumped = t0 == ["taken"] and (bool(env.get("HOOK_CLOCK_T0"))
                                          or holds(env["HOOK_CLOCK_FILE"], env.get("HOOK_CLOCK_TEXT", "")))
            return still + (float(env.get("HOOK_CLOCK_JUMP", "30")) if jumped else 0)

    mod.time = Clock
if env.get("HOOK_WATCH_FILE"):
    real_stop, first_stop = mod.stop, [1]

    def stop(*args, **kwargs):
        if not first_stop or os.getpid() != me:
            return real_stop(*args, **kwargs)
        first_stop.clear()
        pid, comm = noted(env["HOOK_WATCH_PIDS"])
        seen = process(pid) if pid else None
        try:
            group = os.getpgid(pid) if pid else None
        except OSError:
            group = None
        reaped, done = [], threading.Event()
        # Linux has a subreaper; a refused one leaves the status unread when the fake ends first.
        linux = sys.platform.startswith("linux")
        reaping = bool(pid) and linux and subreaper()
        if reaping:
            threading.Thread(target=reap, args=(pid, reaped, done), daemon=True).start()
        with open(env["HOOK_WATCH_FILE"], "a") as f:
            if seen is not None and seen[0] not in ("", "Z", "X") and seen[1] == comm:
                f.write(f"alive {pid} {comm}\\n")
            else:
                f.write(f"not-alive {pid} {seen[1] if seen else '-'} {seen[0] if seen else '-'}\\n")
        # Each signal the runner's stop() sends, as (pid, None, signal, error, before) or (None,
        # group, signal, error, before), error None where the call succeeded: os.kill() with a pid
        # below -1 signals that group. Before is the process's state read just before a call aimed
        # at it (its pid or its group): a state letter, "none" (no process has the pid), or the
        # reading that failed; None for a call aimed elsewhere, which is not read.
        sent = []

        def aimed(p, g):
            return bool(pid) and (p == pid or (group is not None and g == group))

        def call(real, target, sig, *a):
            before = None
            if aimed(*target):
                now = process(pid, name=False)
                before = now[0] if now else "none"
            try:
                r = real(*a)
            except OSError as e:
                sent.append((*target, sig, errno.errorcode.get(e.errno, str(e.errno)), before))
                raise
            sent.append((*target, sig, None, before))
            return r

        def kill(p, sig):
            return call(real_kill, (p, None) if p > 0 else (None, -p), sig, p, sig)

        def killpg(g, sig):
            return call(real_killpg, (None, g), sig, g, sig)

        try:
            os.kill, os.killpg = kill, killpg
            return real_stop(*args, **kwargs)
        finally:
            os.kill, os.killpg = real_kill, real_killpg
            # The calls aimed at that pid or its group. A call counts only if it succeeded and the
            # process was alive, no zombie, just before it: the kernel reports success for a signal
            # sent to a zombie, whoever killed it. The signals of the calls that count.
            aims = [c for c in sent if aimed(c[0], c[1])]
            sigs = {sig for p, g, sig, err, before in aims
                    if err is None and before is not None and len(before) == 1 and before not in "ZX"}
            end, gone_at, seen, death = time.monotonic() + 5, None, None, None
            while pid:
                seen, death = process(pid, name=False), ended(pid, reaped)
                if seen is None or seen[0] in ("Z", "X"):
                    gone_at = gone_at or time.monotonic()
                    # Without a subreaper the fake notes the status before it ends or never.
                    if death or (not reaping and time.monotonic() > gone_at + 0.5):
                        break
                if time.monotonic() > end:
                    break
                time.sleep(0.02)
            done.set()
            calls = ",".join((f"pid:{p}" if p else f"group:{g}") + f":{sig}:{err or 'ok'}:{before or '-'}"
                             for p, g, sig, err, before in sent) or "none"
            with open(env["HOOK_WATCH_FILE"], "a") as f:
                if aims and aims[0][4] in ("Z", "X", "none"):
                    # Dead before the runner's first call aimed at it: someone else ended it.
                    f.write(f"not-killed {pid} {calls} dead-before-first-call:{aims[0][4]}\\n")
                elif death is None and pid and linux and not reaping:
                    f.write(f"unjudged {pid} could not read the child's status: subreaper refused\\n")
                elif death and death[0] == "signal" and death[1] in sigs:
                    f.write(f"killed {pid}\\n")
                elif death is None and not reaping and signal.SIGKILL in sigs:
                    f.write(f"killed-unread {pid}\\n")
                else:
                    f.write(f"not-killed {pid} {calls} ended:{':'.join(map(str, death)) if death else 'unread'}\\n")
                f.write(f"gone {pid}\\n" if pid and (seen is None or seen[0] in ("Z", "X"))
                        else f"running {pid} {seen[0] if seen else '-'}\\n")

    mod.stop = stop
if env.get("HOOK_EXIT_SECS"):
    import atexit
    atexit.register(time.sleep, float(env["HOOK_EXIT_SECS"]))
code = mod.main(sys.argv[2:])
if env.get("HOOK_HOST_FILE"):
    mark("runner", "end")
sys.exit(code)
"""




def config(default, slow4):
    return f"""[profile.default]
slow-timeout = {{ period = "1s", terminate-after = {default} }}
[[profile.default.overrides]]
filter = 'package(pkg) & test(=m::slow4)'
slow-timeout = {{ period = "1s", terminate-after = {slow4} }}
[[profile.default.overrides]]
filter = 'package(other) & test(=m::slow3)'
slow-timeout = {{ period = "1s", terminate-after = 9 }}
"""


def _rust_test_parts():
    """rust-test.sh's reader of a libtest log, as that file has it: untangle() (a bash function),
    the jq program check_libtest() runs, and that program's first part, which takes the events."""
    with open(os.path.join(here, "..", "rust-test.sh")) as f:
        src = f.read()
    start = src.index("\nuntangle() {\n") + 1
    untangle = src[start:src.index("\n}\n", start) + 3]
    opener = "record=\"$(jq -R -s -r '"
    begin = src.index(opener) + len(opener)
    program = src[begin:src.index("' \"$log\")\"", begin)]
    return untangle, program, program[:program.index(" as $events")].strip()


UNTANGLE, CHECK_LIBTEST, EVENTS = _rust_test_parts()
JQ = shutil.which("jq")


def rust_row(text, program):
    """program's output (jq -R -s, raw) on text as the Rust row reads a test's log: rust-test.sh's
    own untangle() first, then its own jq program (check_libtest)."""
    if JQ is None:
        raise SystemExit("libtest-bound-selftest.py: no jq on PATH, which rust-test.sh's reader needs")
    with tempfile.TemporaryDirectory() as d:
        log = os.path.join(d, "test.log")
        with open(log, "wb") as f:
            f.write(text.encode("utf-8", "surrogateescape") if isinstance(text, str) else text)
        subprocess.run(["bash", "-c", UNTANGLE + 'untangle label "$1" >/dev/null', "untangle", log], check=True,
                       stdin=subprocess.DEVNULL)
        return subprocess.run([JQ, "-R", "-s", "-r", program, log], check=True, capture_output=True,
                              stdin=subprocess.DEVNULL).stdout.decode()


def events(text):
    """libtest's events, as the Rust row reads them: rust-test.sh's untangle() and its jq program's
    events (split("\\n"), fromjson, objects), run here on the runner's output."""
    return json.loads(rust_row(text, f"{EVENTS} | tojson"))


def rust_record(text):
    """(planned, reported, suite end) as rust-test.sh's check_libtest reads a log: it calls a log
    incomplete unless reported is planned and the suite end is not "none"."""
    planned, reported, ended, _ = rust_row(text, CHECK_LIBTEST).rstrip("\n").split("\t")
    return int(planned), int(reported), ended


def _sc():
    """sc.py, the reader of the sami-checks rows that run a binary under the runner (set.sh,
    gvisor-run.sh), loaded from that file as it is."""
    spec = importlib.util.spec_from_file_location("sc", os.path.join(here, "..", "..", "sami-checks", "sc.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def sc_reads(text, code):
    """sc.py's verdict on a record and the binary's exit code, as those rows read it: its
    parse_libtest, which every version of sc.py has (status, passed, failed, failures)."""
    with tempfile.TemporaryDirectory() as d:
        log = os.path.join(d, "test.log")
        with open(log, "wb") as f:
            f.write(text.encode("utf-8", "surrogateescape"))
        return _sc().parse_libtest(log, str(code), 0, "rust_test", "selftest", "libtest-bound-selftest")


def results(evs):
    res = {}
    for e in evs:
        if e.get("type") == "test" and e.get("event") in ("ok", "failed", "ignored"):
            res.setdefault(e.get("name"), []).append(e["event"])
    return res


def write_spec(td, tests, extra=None):
    spec, log = os.path.join(td, "spec.json"), os.path.join(td, "argv.log")
    with open(spec, "w") as f:
        json.dump({"tests": tests, **(extra or {})}, f)
    if os.path.exists(log):
        os.unlink(log)
    return spec, log


def env_for(spec, log, env_extra=None):
    """The fake's environment; TEST_TIMEOUT (Bazel's), the run budget and TEST_TARGET only where a case gives them."""
    env = {k: v for k, v in os.environ.items() if k not in ("TEST_TIMEOUT", "LIBTEST_BOUND_RUN_BUDGET", "TEST_TARGET")}
    return dict(env, FAKE_SPEC=spec, FAKE_LOG=log, **(env_extra or {}))


def run(td, tests, args, cfg="nextest.toml", runner_on=True, extra=None, timeout=40, env_extra=None, stdin_closed=False,
        wrap=None):
    """The fake under the runner (or under WRAP, the runner's place taken by a command that runs it)."""
    spec, log = write_spec(td, tests, extra)
    cmd = [fake, *args]
    if runner_on:
        cmd = [sys.executable, *(wrap or [runner]), "--nextest-config", os.path.join(td, cfg), "--package", "pkg",
               "--", *cmd]
    t0 = time.monotonic()
    try:
        p = subprocess.run(cmd, env=env_for(spec, log, env_extra), capture_output=True, timeout=timeout,
                           stdin=subprocess.DEVNULL, preexec_fn=(lambda: os.close(0)) if stdin_closed else None)
        code, out, err = p.returncode, p.stdout.decode(), p.stderr.decode()
    except subprocess.TimeoutExpired as e:
        code, out, err = "timeout", (e.stdout or b"").decode(), (e.stderr or b"").decode()
    argv = [json.loads(line) for line in open(log)] if os.path.exists(log) else []
    return code, out, err, time.monotonic() - t0, argv


def suite_ends(evs):
    return [e for e in evs if e.get("type") == "suite" and e.get("event") in ("ok", "failed")]


def adds_up(evs):
    """(whether there is one suite end and its counts add up to the suite's test_count, its not_run)."""
    ends = suite_ends(evs)
    start = [e for e in evs if e.get("type") == "suite" and e.get("event") == "started"]
    if len(ends) != 1 or not start:
        return False, None
    e = ends[0]
    return e["passed"] + e["failed"] + e["ignored"] + e.get("not_run", 0) == start[0]["test_count"], e.get("not_run")


def pid_of(path, what):
    """The pid the fake wrote for WHAT (binary, child, orphan) in its pids file, or None."""
    try:
        for line in open(path):
            k, _, v = line.strip().partition(" ")
            if k == what and v.isdigit():
                return int(v)
    except OSError:
        pass
    return None


def odd_of(path):
    """(pid, comm in hex or "-") of the process the fake named ODD, from the "odd" line of its pids
    file, written once that process lived; None if there is none."""
    try:
        for line in open(path):
            f = line.split()
            if len(f) == 3 and f[0] == "odd" and f[1].isdigit():
                return int(f[1]), f[2]
    except OSError:
        pass
    return None


def gone(pid):
    """Whether pid names no live process: none, or a zombie its new parent has not reaped yet, as
    /proc shows it, or ps where there is no /proc (macOS). A reading that fails is not gone: as in
    the hook's process(), a ps that exits nonzero or prints no state is a failed reading, whatever
    it printed, and is gone only where kill(pid, 0) then finds no pid either."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    try:
        # Bytes: a process's name (comm) is any bytes, a ")" or no UTF-8 among them.
        with open(f"/proc/{pid}/stat", "rb") as f:
            return f.read().rsplit(b")", 1)[1].split()[0] == b"Z"
    except FileNotFoundError:
        if os.path.isdir("/proc"):
            return True
    except OSError:
        return False
    try:
        p = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return False
    state = p.stdout.strip()
    if p.returncode == 0 and state:
        return state[:1] == "Z"
    try:
        os.kill(pid, 0)  # ps failed: gone only if the pid is gone now too
    except ProcessLookupError:
        return True
    except OSError:
        pass
    return False


def wait_gone(pids, secs=3.0):
    end = time.monotonic() + secs
    while not all(gone(p) for p in pids):
        if time.monotonic() > end:
            return False
        time.sleep(0.05)
    return True


def host_marks(path):
    """The hooked runner's marks (HOOK_HOST_FILE): [(kind, event, time)] of the runner process, the one
    that wrote "runner boot" (the guard, forked from it, may write marks of its own)."""
    try:
        rows = [line.split() for line in open(path)]
    except OSError:
        return []
    rows = [r for r in rows if len(r) == 4]
    boot = [r[0] for r in rows if r[1:3] == ["runner", "boot"]]
    return [(r[1], r[2], float(r[3])) for r in rows if boot and r[0] == boot[0]]


def mark_time(marks, kind, event, last=False):
    times = [t for k, e, t in marks if (k, e) == (kind, event)]
    return (times[-1] if last else times[0]) if times else None


def table_reads(marks, since, until):
    """How many reads of the process table the runner began between since and until (None when either
    is unknown)."""
    if since is None or until is None:
        return None
    return sum(1 for k, e, t in marks if (k, e) == ("table", "start") and since <= t <= until)


HOST_STEPS = ("list", "table", "binary")


def own_time(marks, since, until, steps=HOST_STEPS):
    """The runner's own time from since to until: that span less the time it spent in its host
    steps (each run of the binary's --list, each read of the process table, the binary's start until
    its first bytes; with "wait" in steps, also its waits for the binary's output), where the host's
    scheduling, not the runner, sets how long they take. A step still open at until counts to
    until."""
    spans, opened = [], {}
    for kind, event, t in marks:
        if kind in steps:
            if event == "start":
                opened[kind] = t
            elif kind in opened:
                spans.append((opened.pop(kind), t))
    spans += [(t, until) for t in opened.values()]
    covered, reach = 0.0, since
    for a, b in sorted((max(a, since), min(b, until)) for a, b in spans):
        if b > max(a, reach):
            covered += b - max(a, reach)
            reach = b
    return (until - since) - covered


def has_line(path, text):
    try:
        return any(line.rstrip("\n") == text for line in open(path))
    except OSError:
        return False


def command_of(pid):
    """pid's command line ("" when it cannot be read), from /proc or ps (macOS)."""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return f.read().replace(b"\0", b" ").decode("utf-8", "replace")
    except OSError:
        pass
    try:
        r = subprocess.run(["ps", "-o", "command=", "-p", str(pid)], capture_output=True, text=True,
                           stdin=subprocess.DEVNULL, timeout=10)
    except subprocess.TimeoutExpired:
        return ""
    return r.stdout.strip()


def clean_up(pids):
    """SIGKILL to each recorded pid that still runs a process of this selftest (the fake or one of its
    `sleep 300`), so that a runner that failed to stop them leaves nothing behind; a pid reused by
    another process is left alone. Returns the pids it found running."""
    left = [p for p in pids if p and not gone(p) and any(w in command_of(p) for w in ("fake-libtest", "sleep 300"))]
    for p in left:
        try:
            os.kill(p, signal.SIGKILL)
        except OSError:
            pass
    return left


def exit_watch(p):
    """A thread that waits for p's exit and notes when it saw it: returns (seen, the thread); seen gets
    "at" (time.monotonic() as wait() returns) and "code". The thread does nothing else, so this
    process's reading and parsing of p's output, before or after the exit, does not move that time.
    While it waits, p.poll() in another thread returns None (Popen's wait lock) and reaps nothing;
    once it has reaped p, p.poll() returns the code."""
    seen = {}

    def wait():
        code = p.wait()
        seen["at"] = time.monotonic()
        seen["code"] = code

    t = threading.Thread(target=wait, daemon=True)
    t.start()
    return seen, t


def proc_identities(runner, binary):
    """The runner's tree as this process reads /proc itself, apart from the hook's snapshot: ({"runner",
    "binary", "group", "guard"}, a text), or (None, why not). runner: the pid this process started;
    binary: the pid the fake wrote of itself; group: the binary's process group, from
    /proc/<binary>/stat; guard: the parent of that group's leader, from this process's own walk of
    each /proc/<pid>/stat. Each must stand where libtest-bound.py's guard() puts it: the binary and
    the guard children of the runner, the leader a child of the guard leading its own group, four
    pids. Read while the binary lives."""
    if not os.path.isdir("/proc/self"):
        return None, "no /proc"
    if not binary:
        return None, "no binary pid from the fake yet"
    table = {}
    for e in os.listdir("/proc"):
        if e.isdigit():
            try:
                with open(f"/proc/{e}/stat", "rb") as f:
                    s = f.read()
            except OSError:
                continue
            rest = s[s.rfind(b")") + 2:].split()
            if len(rest) > 2 and rest[1].isdigit() and rest[2].isdigit():
                table[int(e)] = (int(rest[1]), int(rest[2]))
    if binary not in table:
        return None, f"the binary {binary} is not among the {len(table)} processes this process read"
    group = table[binary][1]
    guard = table.get(group, (0, 0))[0]
    ids = {"runner": runner, "binary": binary, "group": group, "guard": guard}
    placed = (table[binary][0] == runner and table.get(group, (0, 0))[1] == group and guard in table
              and table[guard][0] == runner and len(set(ids.values())) == 4)
    return (ids if placed else None), (f"this process's own walk of {len(table)} processes: {ids}"
                                       + ("" if placed else ", not where the runner puts them"))


def main():
    good = total = 0

    def case(name, cond, detail):
        nonlocal good, total
        total += 1
        good += bool(cond)
        print(f"{'ok  ' if cond else 'FAIL'} {name}: {detail}")

    stops = []  # (case, its record's events): every run the runner stopped, for runner-writes-only-failures
    with tempfile.TemporaryDirectory() as td:
        for name, d, s4 in (("nextest.toml", 2, 6), ("short.toml", 2, 2), ("long.toml", 60, 60)):
            with open(os.path.join(td, name), "w") as f:
                f.write(config(d, s4))
        base = {f"m::t{i}": "pass" for i in range(8)}
        hooked = [os.path.join(td, "hooked-runner.py"), runner]
        with open(hooked[0], "w") as f:
            f.write(HOOKED_RUNNER)

        def mine(evs, name):
            """The record's events for name that the runner wrote: each carries its name."""
            return [e for e in evs if e.get("name") == name and "libtest-bound" in str(e.get("stdout", ""))]

        def by_budget(evs, name):
            why = [e.get("stdout", "") for e in evs if e.get("name") == name and e.get("event") == "failed"]
            return bool(why) and why[0].startswith("libtest-bound:") and "run budget of 5 s" in why[0]

        def by_silence(evs, name):
            why = [e.get("stdout", "") for e in evs if e.get("name") == name and e.get("event") == "failed"]
            return bool(why) and why[0].startswith("libtest-bound:") and "had reported no test for" in why[0]

        # No stall: the binary's own run, byte for byte but its timings (one thread: a fixed order).
        t = {**base, "m::bad": "fail"}
        code, out, err, _, argv = run(td, t, [*JSON, "--test-threads", "1"])
        code0, out0, _, _, _ = run(td, t, [*JSON, "--test-threads", "1"], runner_on=False)
        same = re.sub(r'"exec_time": [0-9.]+', "", out) == re.sub(r'"exec_time": [0-9.]+', "", out0)
        runs = [a for a in argv if "--list" not in a]
        case("same-run", code == code0 == 101 and same and err == "" and len(runs) == 1,
             f"exit {code} (alone {code0}), same bytes {same}, stderr {err!r}, runs {len(runs)}")

        # libtest's warning about --logfile (the fake writes it as the nightly does): the runner
        # drops it when the runner added the option, and keeps it when the caller gave it.
        code, out, _, _, _ = run(td, base, [*JSON])
        code1, out1, _, _, _ = run(td, base, [*JSON, "--logfile", os.path.join(td, "own.log")])
        warn = "warning: `--logfile` is deprecated"
        case("logfile-warning", code == code1 == 0 and warn not in out and out1.startswith(warn)
             and out1[len(warn):].startswith('{ "type": "suite"'),
             f"exit {code} and {code1}, runner's option: warning {warn in out}; caller's: warning first "
             f"{out1.startswith(warn)}")

        # Plant 1: a hung test is killed and named in libtest's record, at its bound: the record says
        # its silence bound (2 s in nextest.toml) fired, and it fired when libtest had reported
        # nothing for 2 s on the runner's clock, which here steps 0.25 s at each reading. The
        # decision's own reading is one step past the silence that made it. The stop itself, from
        # that decision until the binary is gone, must take the runner less than 10 s of its own time,
        # and the whole run, from the runner loaded until its main() returns, less than 15 s of it: its
        # own time is the time not spent in its host steps (own_time(): the --list runs, the process
        # table's reads, the binary's start, and before the decision its waits for the binary's output,
        # which the binary's pace sets), which a loaded machine stretches and the runner does not
        # decide. Both read the runner process's own clock, which the stepped clock does not change.
        # What the runner does decide is counted: the stop reads the process table at most 4 times
        # (stop()'s cap; a read takes about 1 s on a machine of 24,000 processes), and each wait for
        # the binary's output before the decision asks for at most 1 s. The time inside a table read
        # is bounded on the wall clock in stop-wall-time, with a table that the case controls.
        t = {**base, "m::stuck": "hang", **{f"m::z{i}": "pass" for i in range(3)}}
        quiet_file, host_file = os.path.join(td, "hang-quiet"), os.path.join(td, "hang-host")
        code, out, err, secs, argv = run(td, t, [*JSON, "--test-threads", "2"], wrap=hooked,
                                         env_extra={"HOOK_CLOCK_STEP": "0.25", "HOOK_QUIET_FILE": quiet_file,
                                                    "HOOK_HOST_FILE": host_file})
        evs = events(out)
        stops.append(("hang-named", evs))
        res, ends = results(evs), suite_ends(evs)
        named = [e for e in evs if e.get("name") == "m::stuck" and e.get("event") == "failed"]
        start = [e for e in evs if e.get("type") == "suite" and e.get("event") == "started"]
        add_up = bool(ends and start) and (ends[-1]["passed"] + ends[-1]["failed"] + ends[-1]["ignored"]
                                           + ends[-1].get("not_run", 0) == start[0]["test_count"])
        why = named[0].get("stdout", "") if named else ""
        bound_fired = (why.startswith("libtest-bound:") and "had reported no test for" in why
                       and "(this one's is 2 s," in why)
        try:
            quiet = float(open(quiet_file).read())
        except (OSError, ValueError):
            quiet = None
        marks = host_marks(host_file)
        boot, decide = mark_time(marks, "runner", "boot"), mark_time(marks, "runner", "decide", last=True)
        gone, end = mark_time(marks, "runner", "gone"), mark_time(marks, "runner", "end")
        stopping = own_time(marks, decide, gone) if decide is not None and gone is not None else None
        whole = (own_time(marks, boot, decide, HOST_STEPS + ("wait",)) + own_time(marks, decide, end)
                 if boot is not None and decide is not None and end is not None else None)
        reads = table_reads(marks, decide, gone)
        asked = [float(e) for k, e, at in marks if k == "waitfor" and decide is not None and at < decide]
        at_bound = quiet is not None and 2.25 - 1e-6 <= quiet < 2.6
        case("hang-named", code == 101 and res.get("m::stuck") == ["failed"] and bound_fired and len(ends) == 1
             and add_up and at_bound and stopping is not None and stopping < 10 and whole is not None and whole < 15
             and reads is not None and reads <= 4 and bool(asked) and max(asked) <= 1.0,
             f"exit {code}, m::stuck {res.get('m::stuck')}, silence bound fired {bound_fired}, silence at the "
             f"decision's reading {quiet} s (at least 2.25 and below 2.6 when it fires at 2 s), decision to binary "
             f"gone {stopping} s of the runner's own time (below 10) with {reads} table reads (at most 4), suite "
             f"ends {len(ends)}, counts add up {add_up}, the whole run {whole} s of its own time (below 15; "
             f"{secs:.1f} s in all), waits before the decision ask at most {max(asked) if asked else None} s (1)")

        # Plant 2: a binary that dies of SIGSEGV is reported as that: its status, nothing added.
        code, out, err, _, _ = run(td, base, [*JSON], extra={"segv_after": 3})
        evs = events(out)
        case("segv-kept", code == 139 and not suite_ends(evs) and "libtest-bound:" not in out,
             f"exit {code}, suite ends {len(suite_ends(evs))}")

        # Plant 3: no test counted twice and nothing run again, around a stall. A held lock
        # stalls three threads; the fourth reports the other tests before the stall.
        t = {"m::a_hold": "lockhang", "m::b_wait": "lock", "m::c_wait": "lock", **base}
        code, out, err, _, argv = run(td, t, [*JSON, "--test-threads", "4"])
        evs = events(out)
        stops.append(("once-each", evs))
        res = results(evs)
        runs = [a for a in argv if "--list" not in a]
        twice = [n for n, v in res.items() if len(v) != 1]
        case("once-each", code == 101 and not twice and len(runs) == 1
             and {n for n, v in res.items() if v == ["failed"]} == {"m::a_hold", "m::b_wait", "m::c_wait"}
             and all(res.get(n) == ["ok"] for n in base),
             f"exit {code}, counted twice {twice}, binary runs {len(runs)}, failed "
             f"{sorted(n for n, v in res.items() if v == ['failed'])}")

        # Plant 4: the bound is the config's: a 4 s test passes under its 6 s override and is
        # stopped when the file gives it 2 s.
        t = {**base, "m::slow4": "slow:4"}
        c6, out6, _, _, _ = run(td, t, [*JSON])
        c2, out2, _, _, _ = run(td, t, [*JSON], cfg="short.toml")
        case("bound-from-config", c6 == 0 and results(events(out6)).get("m::slow4") == ["ok"]
             and c2 == 101 and results(events(out2)).get("m::slow4") == ["failed"],
             f"6 s: exit {c6}; 2 s: exit {c2}")

        # An override for another package does not apply: its 3 s test is stopped at 2 s.
        code, out, _, _, _ = run(td, {**base, "m::slow3": "slow:3"}, [*JSON])
        case("other-package", code == 101 and results(events(out)).get("m::slow3") == ["failed"], f"exit {code}")

        # A result event cut by a child's bytes on stdout: the logfile still has the result, so the
        # stall names only the test that hangs. The runner writes no result libtest reported, so the
        # cut result stays out of the record: no event of the runner's for it, and it is not named.
        # The 8 tests after the hung one are not_run, and the suite end counts one failure: its counts
        # fall one short of the suite's 10 tests (the cut result), and the Rust row reads the record
        # as incomplete.
        code, out, err, secs, _ = run(td, {**base, "m::a_cut": "split", "m::stuck": "hang"}, [*JSON, "--test-threads", "1"])
        evs = events(out)
        stops.append(("cut-event", evs))
        res, ends = results(evs), suite_ends(evs)
        failed = sorted(n for n, v in res.items() if "failed" in v)
        counts = [(e["passed"], e["failed"], e["ignored"], e.get("not_run")) for e in ends]
        case("cut-event", code == 101 and failed == ["m::stuck"] and "m::a_cut" not in res and not mine(evs, "m::a_cut")
             and counts == [(0, 1, 0, 8)],
             f"exit {code}, failed {failed}, m::a_cut {res.get('m::a_cut')} (the runner's events for it "
             f"{len(mine(evs, 'm::a_cut'))}), suite ends' (passed, failed, ignored, not_run) {counts} of 10 tests")

        # Bazel's timeout for the target (TEST_TIMEOUT) at or below a selected test's bound: the
        # runner could never fail that test at its bound, so it refuses before the binary runs.
        t = {**base, "m::slow4": "pass"}
        c6, _, e6, _, a6 = run(td, t, [*JSON], env_extra={"TEST_TIMEOUT": "6"})
        c7, _, _, _, _ = run(td, t, [*JSON], env_extra={"TEST_TIMEOUT": "7"})
        runs6 = [a for a in a6 if "--list" not in a]
        case("outer-timeout", c6 not in (0, 101, "timeout") and "m::slow4 (6 s)" in e6 and not runs6 and c7 == 0,
             f"TEST_TIMEOUT 6: exit {c6}, binary runs {len(runs6)}, stderr {e6.strip()[:100]!r}; 7: exit {c7}")

        # An #[ignore]d test does not run without --ignored (libtest's --list still names it), so
        # its bound does not count against TEST_TIMEOUT; with --ignored it does.
        t = {**base, "m::slow4": "ignored"}
        ci, oi, _, _, _ = run(td, t, [*JSON], env_extra={"TEST_TIMEOUT": "6"})
        cj, _, ej, _, _ = run(td, t, [*JSON, "--ignored"], env_extra={"TEST_TIMEOUT": "6"})
        case("outer-timeout-ignored", ci == 0 and results(events(oi)).get("m::slow4") == ["ignored"]
             and cj not in (0, 101, "timeout") and "m::slow4 (6 s)" in ej,
             f"not run: exit {ci}, m::slow4 {results(events(oi)).get('m::slow4')}; with --ignored: exit {cj}")

        # The run budget (LIBTEST_BOUND_RUN_BUDGET, from a target's BUILD.bazel env), on the runner's
        # clock as the case sets it: it stands still until the case's marker, so that no case depends
        # on how fast this host starts or runs the binary. m::s0 and m::s1 pass, and m::s2 never ends,
        # long before its 60 s bound, so only the budget can stop it: the clock jumps past the 5 s
        # budget once m::s2 runs. The run then fails at the budget: m::s2 is named failed by it, the 5
        # tests after it are not_run, the target is named on stderr, and the counts add up. Three
        # tests of 0.2 s under a 3 s budget, the clock stepped to 2.5 s once the runner has taken the
        # run's start (t0, a hook there: a marker the binary writes can come before it), and with no
        # budget, are the binary's own run, byte for byte but its timings: a budget that fired early
        # would show. The control, a 2 s budget on the same clock, must fire: the step is seen.
        pf = os.path.join(td, "pids-budget")
        t = {f"m::s{i}": "hang" if i == 2 else "pass" for i in range(8)}
        one = [*JSON, "--test-threads", "1"]
        target = "//crates/pkg:pkg_test"
        cb, ob, eb, sb, _ = run(td, t, one, cfg="long.toml", extra={"pids_file": pf}, wrap=hooked,
                                env_extra={"LIBTEST_BOUND_RUN_BUDGET": "5", "TEST_TARGET": target,
                                           "HOOK_CLOCK_FILE": pf, "HOOK_CLOCK_TEXT": "running m::s2"})
        evs = events(ob)
        stops.append(("run-budget-crossed", evs))
        res, (add_up, not_run) = results(evs), adds_up(evs)
        why = [e.get("stdout", "") for e in evs if e.get("type") == "test" and e.get("event") == "failed"]
        named = all(w.startswith("libtest-bound:") and "past its run budget of 5 s" in w and target in w for w in why)
        case("run-budget-crossed", cb == 101 and res.get("m::s2") == ["failed"] and len(why) == 1 and named
             and res.get("m::s0") == res.get("m::s1") == ["ok"] and f"{target} ran" in eb
             and "past its run budget of 5 s" in eb and add_up and not_run == 5,
             f"exit {cb}, failed {len(why)} named {named}, m::s2 {res.get('m::s2')}, counts add up {add_up}, "
             f"not_run {not_run}, {sb:.1f} s, stderr {eb.strip()[:120]!r}")
        clean_up([pid_of(pf, "binary")])

        def bare(text):
            return re.sub(r'"exec_time": [0-9.]+', "", text)

        t = {f"m::s{i}": "slow:0.2" for i in range(3)}
        pf = os.path.join(td, "pids-budget-under")
        alone_code, alone_out, _, _, _ = run(td, t, one, runner_on=False)
        under = {"TEST_TARGET": target, "HOOK_CLOCK_T0": "1", "HOOK_CLOCK_JUMP": "2.5"}
        cu, ou, eu, _, _ = run(td, t, one, cfg="long.toml", extra={"pids_file": pf}, wrap=hooked,
                               env_extra={**under, "LIBTEST_BOUND_RUN_BUDGET": "3"})
        cc, _, ec, _, _ = run(td, t, one, cfg="long.toml", extra={"pids_file": pf}, wrap=hooked,
                              env_extra={**under, "LIBTEST_BOUND_RUN_BUDGET": "2"})
        same_u = bare(ou) == bare(alone_out)
        case("run-budget-under", cu == alone_code == 0 and same_u and eu == "" and cc == 101
             and "past its run budget of 2 s" in ec,
             f"exit {cu} (alone {alone_code}), same bytes {same_u}, stderr {eu.strip()[:80]!r}; control (2 s budget): "
             f"exit {cc}, stderr {ec.strip()[:80]!r}")
        cn, on, en, _, _ = run(td, t, one, cfg="long.toml", env_extra={"TEST_TARGET": target})
        same_n = bare(on) == bare(alone_out)
        case("run-budget-unset", cn == 0 and same_n and en == "", f"exit {cn}, same bytes {same_n}, stderr {en.strip()[:80]!r}")

        # A budget that is not a whole number of seconds above 0, or that is not below Bazel's timeout
        # (TEST_TIMEOUT: Bazel would stop the binary first), is refused before the binary runs.
        cx, _, ex, _, ax = run(td, base, [*JSON], env_extra={"LIBTEST_BOUND_RUN_BUDGET": "3s"})
        c6, _, e6, _, a6 = run(td, base, [*JSON], env_extra={"LIBTEST_BOUND_RUN_BUDGET": "6", "TEST_TIMEOUT": "6"})
        c5, _, _, _, a5 = run(td, base, [*JSON], env_extra={"LIBTEST_BOUND_RUN_BUDGET": "5", "TEST_TIMEOUT": "6"})
        runs6 = [a for a in a6 if "--list" not in a]
        runs5 = [a for a in a5 if "--list" not in a]
        case("run-budget-refused", cx not in (0, 101, "timeout") and "LIBTEST_BOUND_RUN_BUDGET is '3s'" in ex and not ax
             and c6 not in (0, 101, "timeout") and "run budget is 6 s" in e6 and not runs6 and c5 == 0 and len(runs5) == 1,
             f"'3s': exit {cx}, binary calls {len(ax)}; 6 under TEST_TIMEOUT 6: exit {c6}, runs {len(runs6)}; "
             f"5: exit {c5}, runs {len(runs5)}")

        def snapshot_of(path):
            """The controlled table's snapshot, as HOOK_CONTROLLED_TABLE writes it: {"how": "children" or
            "stat", "runner", "binary", "group", "guard": pids, "pids": [each pid]}; {"how": "none"} where
            /proc could not be read; None before it is taken."""
            try:
                rows = [line.split() for line in open(path)]
            except OSError:
                return None
            for f in reversed(rows):
                if f[:1] == ["snapshot"] and len(f) > 1:
                    if f[1] == "none":
                        return {"how": "none"}
                    named = dict(x.split("=", 1) for x in f[2:] if "=" in x)
                    return {"how": f[1], **{k: int(named[k]) if named.get(k, "").isdigit() else 0
                                            for k in ("runner", "binary", "group", "guard")},
                            "pids": [int(x) for x in f[2:] if x.isdigit()]}
            return None

        # SIGTERM, the caller's bound for the whole run (Bazel's test timeout): the binary is stopped,
        # the record names the test it was running as stopped from outside, not by its bound, and
        # the tests that had not started are not_run. Bazel kills the runner 15 s after SIGTERM
        # (--local_termination_grace_seconds), so from SIGTERM to its exit, as the caller sees it, the
        # runner must take less than 10 s of its own time: the time not spent reading the process
        # table, the one host step its stop takes (own_time()); and it reads the table at most 4
        # times, stop()'s cap. The time inside those reads is bounded on the wall clock in
        # stop-wall-time. The exit is the one this process sees (its waiter thread's wait() returns,
        # exit_watch()), not the runner's last mark: an interpreter that is slow to exit after main()
        # returned is still running when Bazel's grace ends (stop-slow-exit). No test binary runs
        # then: the binary's whole list, for the suite end's filtered_out (m::t7 is skipped here: 1),
        # was taken before the binary started, so the fake's log of its runs is the same at the end as
        # at SIGTERM. The case reads as it goes and gives up once the runner has spent 20 s of its own
        # time, or 120 s in all from SIGTERM, its wait for the exit included (a host step that never
        # ends). The binary never ends by itself, so a runner that ends has stopped it.
        def sigterm_run(name, env_more=None):
            pf, host_file = os.path.join(td, f"{name}-pids"), os.path.join(td, f"{name}-host")
            spec, log = write_spec(td, {"m::a_run": "hang", **base}, {"pids_file": pf})
            p = subprocess.Popen([sys.executable, *hooked, "--nextest-config", os.path.join(td, "long.toml"),
                                  "--package", "pkg", "--", fake, *JSON, "--test-threads", "1", "--skip", "m::t7"],
                                 env=env_for(spec, log, {"HOOK_HOST_FILE": host_file, **(env_more or {})}),
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
            seen, waiter = exit_watch(p)
            got = {"binary": None, "code": "not run", "out": b"", "own": None, "wall": None, "reads": None,
                   "stopped": False, "running": False, "runs_at_term": "", "runs_at_end": "-", "runner": p.pid,
                   "ids": None, "ids_text": "not controlled"}
            ctl = (env_more or {}).get("HOOK_CONTROLLED_TABLE")
            try:
                # The fake's test thread writes "running" after libtest's started event is on stdout.
                # SIGTERM must come after that line: before it no test runs for the record to name, and
                # before the runner has set its handler SIGTERM ends the runner (exit -15). Where the
                # case controls the process table, SIGTERM also waits for its snapshot, taken before
                # the runner's loop: the snapshot is no part of the stop. The host's load sets how long
                # the runner, its --list and the binary take to start (5 to 7 s at a load average near
                # 90 on 16 CPUs; 31 to 41 s at 177 to 258, with 32 busy processes added), so the wait
                # counts no polls: it ends once both are there, once the runner has ended, or after
                # 120 s. A binary that never wrote the line fails the case by that name.
                waited, running = time.monotonic(), False
                while p.poll() is None and time.monotonic() - waited < 120:
                    if has_line(pf, "running m::a_run") and (not ctl or snapshot_of(ctl) is not None):
                        running = True
                        break
                    time.sleep(0.05)
                got["running"], got["start_wait"] = running, time.monotonic() - waited
                got["binary"] = pid_of(pf, "binary")
                if ctl:
                    # The runner's tree as this process reads it, before SIGTERM (tree_check()).
                    got["ids"], got["ids_text"] = proc_identities(p.pid, got["binary"])
                got["runs_at_term"] = open(log).read() if os.path.exists(log) else ""
                t0 = time.monotonic()
                p.send_signal(signal.SIGTERM)
                fd, chunks, ended = p.stdout.fileno(), [], False
                while True:
                    now = time.monotonic()
                    if own_time(host_marks(host_file), t0, now) > 20 or now - t0 > 120:
                        break
                    if select.select([fd], [], [], 1.0)[0]:
                        data = os.read(fd, 65536)
                        if not data:
                            ended = True
                            break
                        chunks.append(data)
                got["out"] = b"".join(chunks)
                left = max(0.1, min(20.0, 120 - (time.monotonic() - t0)))
                exited = None
                if ended:
                    waiter.join(timeout=left)
                    if "at" in seen:
                        got["code"], exited = seen["code"], seen["at"]
                    else:
                        got["code"] = f"no exit {left:.0f} s after its output ended"
                else:
                    got["code"] = "past 20 s of its own time or 120 s in all"
                marks = host_marks(host_file)
                if exited is not None:
                    # "wall": this process's clock from its SIGTERM to the exit its waiter thread saw,
                    # nothing else.
                    got["own"], got["wall"] = own_time(marks, t0, exited), exited - t0
                    got["reads"] = table_reads(marks, t0, exited)
                got["runs_at_end"] = open(log).read() if os.path.exists(log) else ""
                got["stopped"] = bool(got["binary"]) and wait_gone([got["binary"]])
            finally:
                if p.poll() is None:
                    p.kill()
                waiter.join(5)
                clean_up([got["binary"] or pid_of(pf, "binary")])
            evs = events(got["out"].decode(errors="replace"))
            stops.append((name, evs))
            res, (add_up, not_run), ends = results(evs), adds_up(evs), suite_ends(evs)
            named = [e.get("stdout", "") for e in evs if e.get("name") == "m::a_run" and e.get("event") == "failed"]
            filtered = [e.get("filtered_out") for e in ends]
            got["record"] = (got["running"] and got["code"] == 143 and res.get("m::a_run") == ["failed"] and bool(named)
                             and named[0].startswith("libtest-bound:") and "SIGTERM" in named[0] and add_up
                             and not_run == 7 and filtered == [1] and got["stopped"])
            got["detail"] = (f"m::a_run running at SIGTERM {got['running']} (after {got.get('start_wait', 0):.1f} s), "
                             f"exit {got['code']}, m::a_run {res.get('m::a_run')}, counts add up {add_up}, not_run "
                             f"{not_run}, filtered_out {filtered}, binary stopped {got['stopped']}")
            return got

        g = sigterm_run("outer-stop")
        runs_after = g["runs_at_end"].count("\n") - g["runs_at_term"].count("\n")
        case("outer-stop", g["record"] and g["own"] is not None and g["own"] < 10 and g["reads"] is not None
             and g["reads"] <= 4 and g["runs_at_end"] == g["runs_at_term"],
             f"{g['detail']}, {g['own']} s of the runner's own time after SIGTERM (below 10) with {g['reads']} "
             f"table reads (at most 4), binary runs after SIGTERM {runs_after}")

        SILENCE_BOUND = 2.0  # nextest.toml's bound for each test: m::stuck's in silence_run

        def last_report(path, evs):
            """When the binary made its last report, by its own stamps (report_stamps): of the reports
            the runner's record holds (each test's started event; each result libtest wrote, not one of
            the runner's), the latest by the stamp of its first write; None without one. The runner
            reads each report after its stamp and restarts its silence on each, so its silence begins
            no earlier than this, however late a report reaches it or this process."""
            held = set()
            for e in evs:
                if e.get("type") == "test" and e.get("event") == "started":
                    held.add(("started", e.get("name")))
                elif e.get("type") == "test" and e.get("event") in ("ok", "failed", "ignored") and "stopped_by" not in e:
                    held.add(("result", e.get("name")))
            first = {}
            try:
                rows = [line.split() for line in open(path)]
            except OSError:
                return None
            for r in rows:
                if len(r) == 3 and (r[0], r[1]) in held:
                    try:
                        t = float(r[2])
                    except ValueError:
                        continue
                    first[(r[0], r[1])] = min(t, first.get((r[0], r[1]), t))
            return max(first.values(), default=None)

        def silence_run(name, env_more, timeout=40, ids_delay=0):
            """A silence stop under the hooked runner (m::stuck never ends, m::ok passes; nextest.toml's
            bound is 2 s), timed by this process alone: from the bound's end, the binary's own stamp of
            its last report (last_report()) plus SILENCE_BOUND, to the runner's exit as this process's
            waiter thread sees it (exit_watch()). Neither end depends on when the runner's output
            reaches this process or when this process reads or parses it, and no mark the runner
            process writes enters it. With a controlled table, the binary makes its first report only
            once the snapshot is taken (start_after: the file the snapshot is written to), so the
            snapshot, the case's own machinery, comes before the window, as it comes before SIGTERM
            in sigterm_run; and this process reads the runner's tree itself while the binary lives
            (proc_identities()); the binary waits for that check too (start_after names both files: the
            snapshot, and <name>-ids, which this process writes once its check is done), so the check never
            races the binary's end. IDS_DELAY holds this process that long before its check (a late
            check, as on a busy host). Returns {"code", "ok": m::stuck reads failed by its silence bound,
            "wall", "runner": its pid, "binary": the pid the fake wrote, "reads": the runner's reads of
            the process table, "ids", "ids_text", "ordered": with a controlled table, whether the
            binary's first report (its own stamp) came after both the snapshot's end (the runner's
            "snapshot end" mark) and this process's check, and the binary saw the snapshot whole when its
            wait ended (start_seen: what the snapshot's file held then is the whole record it holds in
            the end, so the file was not made before its record was whole), "order_text", "refused":
            the runner's listings of /proc refused (HOOK_PROC_ABSENT), "held": its reads of the table
            that held the binary (HOOK_PROC_ABSENT)}."""
            pf, host_file = os.path.join(td, f"{name}-pids"), os.path.join(td, f"{name}-host")
            extra = {"pids_file": pf, "report_stamps": os.path.join(td, f"{name}-reports")}
            ids_mark, seen_file = os.path.join(td, f"{name}-ids"), os.path.join(td, f"{name}-seen")
            ctl = env_more.get("HOOK_CONTROLLED_TABLE")
            if ctl:
                extra.update(start_after=[ctl, ids_mark], start_seen=seen_file)
            spec, log = write_spec(td, {"m::stuck": "hang", "m::ok": "pass"}, extra)
            p = subprocess.Popen([sys.executable, *hooked, "--nextest-config", os.path.join(td, "nextest.toml"),
                                  "--package", "pkg", "--", fake, *JSON, "--test-threads", "2"],
                                 env=env_for(spec, log, {"HOOK_HOST_FILE": host_file, **env_more}),
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
            seen, waiter = exit_watch(p)
            began, chunks, exited, code, ids_at = time.monotonic(), [], None, "timeout", None
            ids, ids_text = None, ("not controlled" if not env_more.get("HOOK_CONTROLLED_TABLE")
                                   else "the fake wrote no binary pid")
            try:
                fd = p.stdout.fileno()
                while time.monotonic() - began < timeout:
                    if ids is None and ids_at is None and env_more.get("HOOK_CONTROLLED_TABLE") and pid_of(pf, "binary"):
                        time.sleep(ids_delay)
                        ids, ids_text = proc_identities(p.pid, pid_of(pf, "binary"))
                        ids_at = time.monotonic()
                        with open(ids_mark + ".part", "w") as f:
                            f.write("checked\n")
                        os.replace(ids_mark + ".part", ids_mark)
                    if not select.select([fd], [], [], 1.0)[0]:
                        continue
                    data = os.read(fd, 65536)
                    if not data:
                        break
                    chunks.append(data)
                waiter.join(timeout=max(0.1, timeout - (time.monotonic() - began)))
                if "at" in seen:
                    code, exited = seen["code"], seen["at"]
            finally:
                if p.poll() is None:
                    p.kill()
                waiter.join(5)
                clean_up([pid_of(pf, "binary")])
            evs = events(b"".join(chunks).decode(errors="replace"))
            stops.append((name, evs))
            ok = code == 101 and results(evs).get("m::stuck") == ["failed"] and by_silence(evs, "m::stuck")
            last = last_report(extra["report_stamps"], evs)
            wall = exited - (last + SILENCE_BOUND) if exited is not None and last is not None else None
            marks = host_marks(host_file)
            reads = sum(1 for k, e, _ in marks if (k, e) == ("table", "start"))
            refused = sum(1 for k, e, _ in marks if (k, e) == ("proc", "refused"))
            held = sum(1 for k, e, _ in marks if (k, e) == ("table", "held"))
            # The snapshot is taken once, so exactly one "snapshot end" mark: a second (an early one
            # written by anything else) would let the first stand for the real end, so none is read.
            ends = [t for k, e, t in marks if (k, e) == ("snapshot", "end")]
            snap_end = ends[0] if len(ends) == 1 else None
            try:
                stamps = [float(r[2]) for r in (line.split() for line in open(extra["report_stamps"])) if len(r) == 3]
            except (OSError, ValueError):
                stamps = []
            first = min(stamps, default=None)
            # What the binary saw in the snapshot's file when its wait ended, against the whole record the
            # file holds now: a mark alone is the hook's own word for when the snapshot ended, and a file
            # made before its record was whole (an empty one, then the record) lets the binary start first.
            try:
                with open(seen_file) as f:
                    saw = json.load(f)[0]
                with open(ctl) as f:
                    final = f.read()
            except (OSError, ValueError, IndexError, TypeError, KeyError):
                saw, final = None, None
            saw_whole = saw is not None and saw == final and final.startswith("snapshot ") and final.endswith("\n")
            ordered = (None not in (first, snap_end, ids_at) and first >= snap_end and first >= ids_at) and saw_whole
            order_text = (f"first report {first}, snapshot end {snap_end} ({len(ends)} mark(s), 1 wanted), "
                          f"identity check done {ids_at}, the binary saw the snapshot "
                          f"{'whole' if saw_whole else 'NOT whole: ' + repr(saw)[:80]}: "
                          f"{'after both' if ordered else 'NOT after both'}")
            return {"code": code, "ok": ok, "wall": wall, "runner": p.pid, "binary": pid_of(pf, "binary"),
                    "reads": reads, "ids": ids, "ids_text": ids_text, "ordered": ordered, "order_text": order_text,
                    "refused": refused, "held": held}

        # The stop's whole time on the wall clock, less than 10 s each, the bound since 9ae88b95: from
        # this process's SIGTERM, and from a silence bound's end (the binary's own stamp of its last
        # report plus the bound), to the runner's exit as this process's waiter thread sees it. The
        # process table the runner reads is controlled (HOOK_CONTROLLED_TABLE): a snapshot of the
        # runner's own tree, taken before either stop can begin, which the runner's code reads as ever
        # (each pid's live stat). A read of it so does not grow with the machine's process count, the
        # search for the tree is no part of the stop, and time spent inside a read in the stop (a delay
        # in the runner's own scan) shows.
        has_proc = os.path.isdir("/proc/self")
        me_now = os.getpid()
        kernel_way = "children" if os.path.exists(f"/proc/{me_now}/task/{me_now}/children") else "stat"

        def tree_check(path, run, way):
            """(whether RUN's snapshot holds the runner's tree, found by WAY; a text). Where /proc can be
            read, the snapshot must hold, pid by pid, the four processes this process found itself
            (run["ids"], proc_identities(): the runner it started, the binary by the pid the fake wrote,
            the binary's group's leader and the guard, that leader's parent), and nothing the snapshot
            says of itself chooses them. Where /proc cannot be read (macOS), the snapshot is "none" and
            the runner reads its table from ps, uncontrolled."""
            snap = snapshot_of(path)
            if not has_proc:
                return snap == {"how": "none"}, f"no /proc: the table is ps's (snapshot {snap})"
            if not snap or snap["how"] == "none" or not run["ids"]:
                return False, f"snapshot {snap}; {run['ids_text']}"
            held = {k: v in snap["pids"] for k, v in run["ids"].items()}
            ok = snap["how"] == way and all(held.values()) and len(snap["pids"]) < 50
            return ok, (f"snapshot by {snap['how']} (want {way}) of {len(snap['pids'])} pids (below 50), held of "
                        f"{run['ids_text']}: {held}")

        wall_ctl = os.path.join(td, "wall-controlled")
        g = sigterm_run("wall-sigterm", {"HOOK_CONTROLLED_TABLE": wall_ctl + "-sigterm"})
        s = silence_run("wall-silence", {"HOOK_CONTROLLED_TABLE": wall_ctl + "-silence"})
        g_tree, g_text = tree_check(wall_ctl + "-sigterm", g, kernel_way)
        s_tree, s_text = tree_check(wall_ctl + "-silence", s, kernel_way)
        case("stop-wall-time", g["record"] and g["wall"] is not None and g["wall"] < 10 and bool(g["reads"]) and g_tree
             and s["ok"] and s["wall"] is not None and s["wall"] < 10 and s["reads"] > 0 and s_tree and s["ordered"],
             f"SIGTERM: {g['detail']}, {g['wall']} s on the wall clock from SIGTERM to the runner's exit (below 10), "
             f"{g['reads']} table reads; {g_text}. Silence stop: exit {s['code']}, m::stuck by its bound {s['ok']}, "
             f"{s['wall']} s on the wall clock from the bound's end to the runner's exit (below 10), {s['reads']} table "
             f"reads; {s_text}; {s['order_text']}")

        # The snapshot by each /proc/<pid>/stat's parent on any kernel (HOOK_CHILDREN_ABSENT): where the
        # kernel has the children file, stop-wall-time reads the tree through it, and this case reads it
        # the way our agent pods' kernel leaves. It must hold the runner's tree all the same, pid by pid.
        fb_ctl = os.path.join(td, "fallback-controlled")
        fs = silence_run("table-fallback", {"HOOK_CONTROLLED_TABLE": fb_ctl, "HOOK_CHILDREN_ABSENT": "1"})
        fb_tree, fb_text = tree_check(fb_ctl, fs, "stat")
        case("controlled-table-fallback", fs["ok"] and fb_tree and fs["ordered"],
             f"exit {fs['code']}, m::stuck by its bound {fs['ok']}; {fb_text}; {fs['order_text']}")

        # This process's identity check, held 4 s (as on a busy host), still sees the binary: the binary
        # makes no report until the check is done (start_after), so it cannot end first. Before (d5e8322e),
        # the binary waited for the snapshot alone, and a check 4 s late found it gone (its stop took 0.18 s).
        late_ctl = os.path.join(td, "late-check-controlled")
        ls = silence_run("late-check", {"HOOK_CONTROLLED_TABLE": late_ctl}, ids_delay=4)
        ls_tree, ls_text = tree_check(late_ctl, ls, kernel_way)
        case("controlled-table-late-check", ls["ok"] and ls_tree and ls["ordered"],
             f"exit {ls['code']}, m::stuck by its bound {ls['ok']}; {ls_text}; {ls['order_text']}")

        # Where /proc cannot be read (macOS; here HOOK_PROC_ABSENT), the snapshot is "none", and the
        # runner reads its table as it does there: each of its listings of /proc fails, so each read of
        # the table is ps's, and at least one of them must hold the binary (a broken ps reading, with the
        # runner still reading /proc on Linux, passed before). The snapshot's end is marked all the same,
        # so the order reads. Before (2f59c5d1) that branch marked nothing, and every controlled silence
        # run there failed on the order alone.
        np_ctl = os.path.join(td, "no-proc-controlled")
        nps = silence_run("no-proc", {"HOOK_CONTROLLED_TABLE": np_ctl, "HOOK_PROC_ABSENT": "1"})
        case("controlled-table-no-proc", nps["ok"] and snapshot_of(np_ctl) == {"how": "none"} and nps["ordered"]
             and nps["reads"] > 0 and nps["refused"] == nps["reads"] and nps["held"] > 0,
             f"exit {nps['code']}, m::stuck by its bound {nps['ok']}; snapshot {snapshot_of(np_ctl)}; {nps['reads']} table "
             f"reads, {nps['refused']} listings of /proc refused (each read's), {nps['held']} reads (ps's) that held the "
             f"binary; {nps['order_text']}")

        # The order is read from exactly one "snapshot end" mark: with a second one, written at the
        # runner's start (HOOK_EXTRA_SNAPSHOT_MARK), an early mark could stand for the snapshot's end,
        # so the order must not read. (With the first mark read, a binary that did not wait for the
        # snapshot passed, its first report 0.88 s before the snapshot's end.)
        em_ctl = os.path.join(td, "extra-mark-controlled")
        ems = silence_run("extra-mark", {"HOOK_CONTROLLED_TABLE": em_ctl, "HOOK_EXTRA_SNAPSHOT_MARK": "1"})
        case("snapshot-end-marked-once", ems["ok"] and ems["ordered"] is False and "(2 mark(s), 1 wanted)" in ems["order_text"],
             f"exit {ems['code']}, m::stuck by its bound {ems['ok']}; {ems['order_text']} (must not read as ordered)")

        # The bounds above are timed to the exit this process sees, not to the runner's last mark: a
        # runner whose interpreter takes 11 s to exit after its main() returned and "runner end" was
        # marked (HOOK_EXIT_SECS) is still running when Bazel's grace ends, so the SIGTERM stop's own
        # time and wall time, and the silence stop's wall time, must each read 10 s or more here.
        gs = sigterm_run("slow-exit-sigterm", {"HOOK_EXIT_SECS": "11",
                                               "HOOK_CONTROLLED_TABLE": os.path.join(td, "slow-controlled-sigterm")})
        ss = silence_run("slow-exit-silence", {"HOOK_EXIT_SECS": "11",
                                               "HOOK_CONTROLLED_TABLE": os.path.join(td, "slow-controlled-silence")})
        case("stop-slow-exit", gs["record"] and gs["own"] is not None and gs["own"] >= 10 and gs["wall"] is not None
             and gs["wall"] >= 10 and ss["ok"] and ss["wall"] is not None and ss["wall"] >= 10 and ss["ordered"],
             f"SIGTERM: {gs['detail']}, {gs['own']} s of its own time and {gs['wall']} s on the wall clock to the "
             f"runner's exit (each at least 10); silence stop: exit {ss['code']}, m::stuck by its bound {ss['ok']}, "
             f"{ss['wall']} s on the wall clock from the bound's end to the runner's exit (at least 10); {ss['order_text']}")

        # Only the stop is timed. The snapshot is taken before either stop can begin (before SIGTERM,
        # and before the binary's first report in the silence run), so however long its search takes
        # (on a busy host), it is outside both stopwatches, while the runner's own reads of the table in
        # its stop are inside. Here the snapshot takes 11 s longer (HOOK_SNAPSHOT_SECS) and
        # the runner's first read of the table in its stop is held 11 s (HOOK_TABLE): each stop must read
        # 10 s or more (the hold counts) and below 21 s (the hold and the 10 s bound; the snapshot inside
        # the stop would put it past 21 s), and each snapshot must hold the runner's tree. The silence
        # run must also show the order itself: the binary's first report after the snapshot's end. The
        # bound below 21 s alone does not: with the binary not waiting for the snapshot, the silence
        # stop read 20.77 s and passed it.
        def slow_snap(run_name):
            return {"HOOK_SNAPSHOT_SECS": "11", "HOOK_TABLE_ENTERED": os.path.join(td, f"snap-slow-{run_name}-held"),
                    "HOOK_TABLE_SECS": "11", "HOOK_CONTROLLED_TABLE": os.path.join(td, f"snap-slow-{run_name}")}

        gn = sigterm_run("snapshot-slow-sigterm", slow_snap("sigterm"))
        sn = silence_run("snapshot-slow-silence", slow_snap("silence"), timeout=90)
        gn_tree, gn_text = tree_check(os.path.join(td, "snap-slow-sigterm"), gn, kernel_way)
        sn_tree, sn_text = tree_check(os.path.join(td, "snap-slow-silence"), sn, kernel_way)
        case("stop-wall-time-slow-snapshot-and-read", gn["record"] and gn["wall"] is not None and 10 <= gn["wall"] < 21
             and gn_tree and sn["ok"] and sn["wall"] is not None and 10 <= sn["wall"] < 21 and sn_tree and sn["ordered"],
             f"SIGTERM: {gn['detail']}, {gn['wall']} s on the wall clock from SIGTERM to the runner's exit (at least "
             f"10, below 21); {gn_text}. Silence stop: exit {sn['code']}, m::stuck by its bound {sn['ok']}, "
             f"{sn['wall']} s from the bound's end to the runner's exit (at least 10, below 21); {sn_text}; "
             f"{sn['order_text']}")

        # The binary's descendants are stopped with it: a child in a session and group of its own
        # (the binary's descendant, found in the process table), and a grandchild whose parent had
        # exited (no longer the binary's descendant; still in the binary's process group).
        pf = os.path.join(td, "pids-tree")
        code, out, err, secs, _ = run(td, {**base, "m::spawner": "spawnhang"}, [*JSON, "--test-threads", "1"],
                                      extra={"pids_file": pf})
        pids = {k: pid_of(pf, k) for k in ("binary", "child", "orphan")}
        stopped = all(pids.values()) and wait_gone(list(pids.values()))
        left = clean_up(list(pids.values()))
        case("descendants-stopped", code == 101 and stopped, f"exit {code}, pids {pids}, left running {left}")

        # A process named with a space, a ")" and a byte that is no UTF-8 (omp-builtins'
        # proc_snapshot tests start `p\377q`), in the binary's process group, as /proc/PID/stat
        # holds it: the runner reads the process table at the bound all the same, fails the hung
        # test by name, saying its silence bound (2 s in nextest.toml) fired, and stops that process
        # with the binary. No clock of the whole call is asserted (a loaded machine is slow to start
        # and list); run()'s timeout stops a runner that never ends. "Stopped" checks something only
        # if the process lived until the stop, and the runner stopped it: the hooked runner reads,
        # as stop() begins, that the process the fake noted lives with the comm the fake noted;
        # records each signal the runner's stop() sent to that pid or its process group, whether
        # the call succeeded and the process's state just before it; and, once stop() returns,
        # reads that it is gone and that it died of a signal such a call sent, by its exit status
        # (HOOK_WATCH_FILE). A call counts only where the process was alive, no zombie, just before
        # it, and a process already dead before the first call aimed at it fails the case: someone
        # else ended it. A stop that sent it no signal, or only calls that failed or a signal it did
        # not die of, fails the case, whatever else ended it. Only where no subreaper reads the
        # status (not Linux) and the fake did not note it (it ended first, or its Python, macOS's
        # before 3.13, has no os.waitid) is a call that counts, with SIGKILL, the signal the runner
        # sends, the evidence; the case then says the status was unread. An outside SIGKILL sent
        # from a few milliseconds before the hook's reading of the state until the runner's own
        # call reads as the runner's kill (the commit body says why that stays).
        # On Linux, where prctl refuses the subreaper and no status was read, the
        # case fails and says so, without judging the stop. Its name must be ODD where /proc is
        # read, else (macOS's ps) that of the link or of sleep.
        pf, wf = os.path.join(td, "pids-odd"), os.path.join(td, "watch-odd")
        code, out, err, secs, _ = run(td, {**base, "m::odd": "namehang"}, [*JSON, "--test-threads", "1"],
                                      extra={"pids_file": pf}, wrap=hooked,
                                      env_extra={"HOOK_WATCH_PIDS": pf, "HOOK_WATCH_FILE": wf})
        evs = events(out)
        stops.append(("odd-process-name", evs))
        res, (add_up, _) = results(evs), adds_up(evs)
        named = [e.get("stdout", "") for e in evs if e.get("name") == "m::odd" and e.get("event") == "failed"]
        why = named[0] if named else ""
        bound_fired = (why.startswith("libtest-bound:") and "had reported no test for" in why
                       and "(this one's is 2 s," in why)
        odd, binary = odd_of(pf), pid_of(pf, "binary")
        named_odd = bool(odd) and (odd[1] == ODD.hex() if os.path.isdir("/proc")
                                   else odd[1] in (ODD.hex(), b"p) q".hex(), b"sleep".hex()))
        try:
            watched = open(wf).read().splitlines()
        except OSError:
            watched = []
        killed = ("killed",) if sys.platform.startswith("linux") else ("killed", "killed-unread")
        at_stop = bool(odd) and any(watched == [f"alive {odd[0]} {odd[1]}", f"{k} {odd[0]}", f"gone {odd[0]}"]
                                    for k in killed)
        stopped = bool(odd and binary) and wait_gone([binary, odd[0]])
        left = clean_up([binary, odd[0] if odd else None])
        unjudged = next((w.split(" ", 2)[2] for w in watched if w.startswith("unjudged ")), None)
        unread = (("the macOS limit: no subreaper, and the fake's Python has no os.waitid (macOS before Python 3.13), "
                   "so no status is read at all" if odd and has_line(pf, f"odd-status-unread {odd[0]} no-os.waitid")
                   else "the macOS limit: no subreaper, and the fake ended before it noted the status")
                  if any(w.startswith("killed-unread ") for w in watched) else None)
        note = (f"not judged: {unjudged}; " if unjudged else "") + (f"status unread ({unread}); " if unread else "")
        case("odd-process-name", code == 101 and res.get("m::odd") == ["failed"] and bound_fired and add_up
             and named_odd and at_stop and stopped,
             f"{note}exit {code}, m::odd {res.get('m::odd')}, silence bound fired {bound_fired}, counts add up "
             f"{add_up}, comm {odd[1] if odd else None}, at the stop {watched}, stopped {stopped}, left running "
             f"{left}, {secs:.1f} s, stderr {err.strip()[-100:]!r}")

        # A result libtest writes after the runner decided to stop the binary, here while stop() reads
        # the process table, changes nothing: the test reads failed by its silence bound, once, and
        # nothing libtest writes after the decision (that result, the tests after it, its own suite
        # end) is in the record; the 8 tests after it are not_run. The test passes only once stop()
        # has begun its read, and that read waits until the result is written.
        entered, wrote = os.path.join(td, "late-entered"), os.path.join(td, "late-wrote")
        code, out, err, secs, _ = run(td, {**base, "m::late": "until"}, [*JSON, "--test-threads", "1"],
                                      extra={"until": entered, "wrote": wrote}, wrap=hooked,
                                      env_extra={"HOOK_TABLE_ENTERED": entered, "HOOK_TABLE_WAIT": wrote})
        evs = events(out)
        stops.append(("late-result-stays-failed", evs))
        res, (add_up, not_run) = results(evs), adds_up(evs)
        named = [e.get("stdout", "") for e in evs if e.get("name") == "m::late" and e.get("event") == "failed"]
        bound_fired = bool(named) and named[0].startswith("libtest-bound:") and "had reported no test for" in named[0]
        late = os.path.exists(wrote)
        case("late-result-stays-failed", code == 101 and late and res.get("m::late") == ["failed"] and bound_fired
             and add_up and not_run == 8,
             f"exit {code}, result written during stop() {late}, m::late {res.get('m::late')}, bound fired "
             f"{bound_fired}, counts add up {add_up}, not_run {not_run}, {secs:.1f} s, stderr {err.strip()[-100:]!r}")

        # A child's text with no newline yet when the runner decides, and after it on the same line a
        # result libtest writes after the decision (while stop() reads the table): the child's text
        # passes through and its line is ended, the late result is not in the record, and the test
        # reads failed by its silence bound, once.
        entered, wrote = os.path.join(td, "prompt-entered"), os.path.join(td, "prompt-wrote")
        code, out, err, secs, _ = run(td, {**base, "m::late": "promptuntil"}, [*JSON, "--test-threads", "1"],
                                      extra={"until": entered, "wrote": wrote}, wrap=hooked,
                                      env_extra={"HOOK_TABLE_ENTERED": entered, "HOOK_TABLE_WAIT": wrote})
        evs = events(out)
        stops.append(("late-event-after-plain-text", evs))
        res, (add_up, not_run) = results(evs), adds_up(evs)
        named = [e.get("stdout", "") for e in evs if e.get("name") == "m::late" and e.get("event") == "failed"]
        bound_fired = bool(named) and named[0].startswith("libtest-bound:") and "had reported no test for" in named[0]
        prompt = "a child's prompt: \n" in out
        case("late-event-after-plain-text", code == 101 and os.path.exists(wrote) and res.get("m::late") == ["failed"]
             and bound_fired and prompt and add_up and not_run == 8,
             f"exit {code}, m::late {res.get('m::late')}, bound fired {bound_fired}, the prompt's line ended "
             f"{prompt}, counts add up {add_up}, not_run {not_run}, {secs:.1f} s")

        # A result libtest wrote just before the runner decided, not read yet (written as the decision
        # begins, at a silence bound): the runner reads all libtest has written before it decides, so
        # the result counts, the silence is over, and the run goes on to libtest's own end.
        entered, wrote = os.path.join(td, "edge-entered"), os.path.join(td, "edge-wrote")
        code, out, err, secs, _ = run(td, {**base, "m::edge": "until"}, [*JSON, "--test-threads", "1"],
                                      extra={"until": entered, "wrote": wrote}, wrap=hooked,
                                      env_extra={"HOOK_CLOSE_ENTERED": entered, "HOOK_CLOSE_WAIT": wrote})
        evs = events(out)
        res = results(evs)
        case("result-before-decision-reads-ok", code == 0 and os.path.exists(wrote) and res.get("m::edge") == ["ok"]
             and all(res.get(n) == ["ok"] for n in base) and len(suite_ends(evs)) == 1 and "libtest-bound:" not in out,
             f"exit {code}, the decision began {os.path.exists(entered)}, m::edge {res.get('m::edge')}, "
             f"suite ends {len(suite_ends(evs))}, {secs:.1f} s")

        def at_cutoff(name, tests, threads, hook, wait_text, more_extra=None, more_env=None):
            """A run whose 5 s budget passes once the first test waits (the clock jumps then), and whose
            decision waits at hook (CLOSE: before it reads the pipe; LOG: after the pipe's bytes,
            before the --logfile) until the pids file holds wait_text, the file "until" made as that
            wait begins."""
            pf, entered, wrote = (os.path.join(td, f"{name}-{n}") for n in ("pids", "entered", "wrote"))
            code, out, err, secs, _ = run(
                td, tests, [*JSON, "--test-threads", str(threads)], cfg="long.toml", wrap=hooked,
                extra={"pids_file": pf, "until": entered, "wrote": wrote, **(more_extra or {})},
                env_extra={"LIBTEST_BOUND_RUN_BUDGET": "5", "HOOK_CLOCK_FILE": pf, "HOOK_CLOCK_TEXT": f"waiting {min(tests)}",
                           f"HOOK_{hook}_ENTERED": entered, f"HOOK_{hook}_WAIT": pf, f"HOOK_{hook}_TEXT": wait_text,
                           **(more_env or {})})
            clean_up([pid_of(pf, "binary")])
            evs = events(out)
            stops.append((name, evs))
            return code, evs, out, os.path.exists(wrote), secs

        # One cutoff, the pipe's first: at the decision the runner reads the bytes the pipe holds,
        # then the --logfile to its end. m::a's result (its --logfile line, then its event) and m::b's
        # started event are written between the two (the hook holds the --logfile read until m::b
        # runs), at the run budget. The --logfile read sees m::a finished, so the runner does not name
        # it; its event and m::b's start came after the pipe's bytes were taken, so neither is in the
        # record: m::a's result is missing (no event for it, of libtest's or the runner's), never
        # counted twice and never named, and m::b counts not_run. Read the --logfile before the pipe
        # and the pipe's bytes would hold m::b's start, so the runner would fail m::b, which started
        # after the --logfile's cutoff.
        code, evs, out, wrote, secs = at_cutoff("cutoff", {"m::a": "until", "m::b": "hang"}, 1, "LOG", "running m::b")
        res, (_, not_run) = results(evs), adds_up(evs)
        b_out = not [e for e in evs if e.get("name") == "m::b"]
        case("one-cutoff-for-pipe-and-logfile", code == 101 and wrote and "m::a" not in res and not mine(evs, "m::a")
             and b_out and not_run == 1,
             f"exit {code}, m::a {res.get('m::a')} (the runner's events for it {len(mine(evs, 'm::a'))}), m::b left out "
             f"{b_out}, not_run {not_run}, {secs:.1f} s")

        # A result in the --logfile at the decision whose event on stdout a child's line cut (m::edge,
        # written as the decision begins, at a silence bound, while m::hang hangs): the runner reads
        # the --logfile at the decision too, so m::edge has finished, the silence is over and the run
        # goes on. At the next silence bound only m::hang is failed, by it; m::edge, whose event no
        # reader can take, is not named and gets no event of the runner's.
        entered, wrote = os.path.join(td, "logcut-entered"), os.path.join(td, "logcut-wrote")
        code, out, err, secs, _ = run(td, {"m::edge": "untilcut", "m::hang": "hang"}, [*JSON, "--test-threads", "2"],
                                      extra={"until": entered, "wrote": wrote}, wrap=hooked,
                                      env_extra={"HOOK_CLOSE_ENTERED": entered, "HOOK_CLOSE_WAIT": wrote})
        evs = events(out)
        stops.append(("logfile-read-at-cutoff", evs))
        res = results(evs)
        case("logfile-read-at-cutoff", code == 101 and os.path.exists(wrote) and "m::edge" not in res
             and not mine(evs, "m::edge") and res.get("m::hang") == ["failed"] and by_silence(evs, "m::hang"),
             f"exit {code}, m::edge {res.get('m::edge')} (the runner's events for it {len(mine(evs, 'm::edge'))}), "
             f"m::hang {res.get('m::hang')} by its bound {by_silence(evs, 'm::hang')}, {secs:.1f} s")

        # The cutoff is a snapshot: what the pipe holds when the runner measures it, and no more. At
        # the run budget, a child's line is in the pipe (written while the decision waits); m::snap's
        # result (its --logfile line, then its event) comes while close() reads the pipe. Reading on
        # until the pipe is empty would take its event (and a writer that never lets the pipe empty
        # would hold close(), and SIGTERM, forever); not reading the pipe at the decision would lose
        # the child's line. The record holds the child's line and not m::snap's event; the --logfile,
        # read after the pipe, holds m::snap's result, so it is not named either. m::z, which starts
        # after m::snap's result (no test that finishes follows it: one would finish while the hook
        # holds the gap between the pipe and the --logfile), is not in the record and counts not_run.
        pf, half, entered, entered2, wrote = (os.path.join(td, f"snap-{n}")
                                              for n in ("pids", "half", "entered", "entered2", "wrote"))
        code, out, err, secs, _ = run(td, {"m::snap": "snapshot", "m::z": "hang"}, [*JSON, "--test-threads", "1"],
                                      cfg="long.toml", wrap=hooked,
                                      extra={"pids_file": pf, "half": half, "until": entered, "until2": entered2,
                                             "wrote": wrote},
                                      env_extra={"LIBTEST_BOUND_RUN_BUDGET": "5", "HOOK_CLOCK_FILE": pf,
                                                 "HOOK_CLOCK_TEXT": "waiting m::snap", "HOOK_CLOSE_ENTERED": entered,
                                                 "HOOK_CLOSE_WAIT": half, "HOOK_READ_ENTERED": entered2,
                                                 "HOOK_READ_WAIT": wrote})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("close-reads-only-its-snapshot", evs))
        res, (_, not_run) = results(evs), adds_up(evs)
        line = "a child's line\n" in out
        z_out = not [e for e in evs if e.get("name") == "m::z"]
        case("close-reads-only-its-snapshot", code == 101 and os.path.exists(wrote) and "m::snap" not in res
             and not mine(evs, "m::snap") and line and z_out and not_run == 1,
             f"exit {code}, result written during close() {os.path.exists(wrote)}, m::snap {res.get('m::snap')} (the "
             f"runner's events for it {len(mine(evs, 'm::snap'))}), the child's line {line}, m::z left out {z_out}, "
             f"not_run {not_run}, {secs:.1f} s")

        # A result whose --logfile line was written before the decision and whose event comes after it
        # (during stop()), at the run budget: the --logfile read at the decision sees m::a finished, so
        # the runner does not name it, and its later event is not in the record: its result is
        # missing, never wrong. m::b, which starts after that event, is not in the record and counts
        # not_run.
        code, evs, out, wrote, secs = at_cutoff(
            "logfirst", {"m::a": "loguntil2", "m::b": "hang"}, 1, "CLOSE", "logged m::a",
            more_extra={"until2": os.path.join(td, "logfirst-entered2")},
            more_env={"HOOK_TABLE_ENTERED": os.path.join(td, "logfirst-entered2"),
                      "HOOK_TABLE_WAIT": os.path.join(td, "logfirst-wrote")})
        res, (_, not_run) = results(evs), adds_up(evs)
        b_out = not [e for e in evs if e.get("name") == "m::b"]
        case("result-event-after-cutoff", code == 101 and wrote and "m::a" not in res and not mine(evs, "m::a")
             and b_out and not_run == 1,
             f"exit {code}, event written during stop() {wrote}, m::a {res.get('m::a')} (the runner's events for it "
             f"{len(mine(evs, 'm::a'))}), m::b left out {b_out}, not_run {not_run}, {secs:.1f} s")

        # A result event that a child's line cuts at the decision: m::a's --logfile line, then its event
        # cut by a child's line, then m::b's start, all written while the decision waits at the run
        # budget, before the runner reads the pipe. The --logfile read after the pipe's bytes sees m::a
        # finished: it is not named, and its result, which no reader can take from its cut event, is
        # missing from the record, with no event of the runner's for it. m::b is failed by the budget,
        # by name.
        code, evs, out, wrote, secs = at_cutoff("notblamed", {"m::a": "untilcut", "m::b": "hang"}, 1, "CLOSE",
                                                "running m::b")
        res, (_, not_run) = results(evs), adds_up(evs)
        case("cut-result-not-blamed", code == 101 and wrote and "m::a" not in res and not mine(evs, "m::a")
             and res.get("m::b") == ["failed"] and by_budget(evs, "m::b") and not_run == 0,
             f"exit {code}, m::a {res.get('m::a')} (the runner's events for it {len(mine(evs, 'm::a'))}), m::b "
             f"{res.get('m::b')} by the budget {by_budget(evs, 'm::b')}, not_run {not_run}, {secs:.1f} s")

        # The runner's events are written as libtest writes them (`{ "type": "test", `). rust-test.sh's
        # untangle() moves an event that follows a child's text on its line to a line of its own, and
        # holds that text until a line that is not such an event: m::a's result comes after a child's
        # prompt with no newline, then m::b starts and never ends. The held prompt goes in front of
        # the next line in another form, so an event of the runner's in another form would not be
        # read: here m::b reads failed by its bound, m::a ok, and the suite end is read.
        pf, until, wrote = (os.path.join(td, f"form-{n}") for n in ("pids", "until", "wrote"))
        open(until, "w").close()
        code, out, err, secs, _ = run(td, {"m::a": "promptuntil", "m::b": "hang"}, [*JSON, "--test-threads", "1"],
                                      extra={"pids_file": pf, "until": until, "wrote": wrote})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("runner-events-in-libtest-form", evs))
        res = results(evs)
        tangled = "a child's prompt: { \"type\": \"test\", \"name\": \"m::a\"" in out
        case("runner-events-in-libtest-form", code == 101 and tangled and res.get("m::a") == ["ok"]
             and res.get("m::b") == ["failed"] and by_silence(evs, "m::b") and len(suite_ends(evs)) == 1,
             f"exit {code}, the prompt before m::a's event {tangled}, m::a {res.get('m::a')}, m::b {res.get('m::b')} "
             f"by its bound {by_silence(evs, 'm::b')}, suite ends {len(suite_ends(evs))}, {secs:.1f} s")

        # A result event whole at the cutoff whose newline has not come (pipe backpressure or a short
        # write can split an event before its newline): the runner reads the event on the
        # line not yet ended as it closes the record, so the suite end counts the result the record
        # holds. m::a never ends; m::b's event is whole, with no newline, when the run budget passes.
        # m::b reads ok, from libtest's own event, m::a is failed by the budget, and the counts add up.
        pf = os.path.join(td, "nonewline-pids")
        code, out, err, secs, _ = run(td, {"m::a": "hang", "m::b": "nonewline"}, [*JSON, "--test-threads", "2"],
                                      cfg="long.toml", wrap=hooked, extra={"pids_file": pf},
                                      env_extra={"LIBTEST_BOUND_RUN_BUDGET": "5", "HOOK_CLOCK_FILE": pf,
                                                 "HOOK_CLOCK_TEXT": "half m::b"})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("event-whole-at-cutoff", evs))
        res, (add_up, not_run) = results(evs), adds_up(evs)
        case("event-whole-at-cutoff", code == 101 and res.get("m::b") == ["ok"] and not mine(evs, "m::b")
             and res.get("m::a") == ["failed"] and by_budget(evs, "m::a") and add_up and not_run == 0,
             f"exit {code}, m::b {res.get('m::b')} (the runner's {len(mine(evs, 'm::b'))}), m::a {res.get('m::a')} by "
             f"the budget {by_budget(evs, 'm::a')}, counts add up {add_up}, not_run {not_run}, {secs:.1f} s")

        # The --logfile reader is strict: a line counts only as `ok NAME`, `failed NAME`, `ignored
        # NAME` or `ignored: <message> NAME`, NAME a test that --list names. m::a fails as a
        # should_panic test whose panic message is not the one expected: its entry is three lines,
        # the first ending with the word "string" (no test), the second the panic message, escaped,
        # holding `ok m::c`, the third ending with m::a; it reads failed, once, from libtest's own
        # event. m::b is ignored with the one-line message `needs m::c`: its entry is read (its event
        # comes only during stop(), after the cutoff), so it is not named. m::c never ends: no word of
        # a message counts it finished, so its silence bound fails it, and not_run is 0 (a word taken
        # for a test would make it -1).
        pf, entered, wrote = (os.path.join(td, f"strict-{n}") for n in ("pids", "entered", "wrote"))
        code, out, err, secs, _ = run(td, {"m::a": "msgfail", "m::b": "ignoredlate", "m::c": "hang"},
                                      [*JSON, "--test-threads", "3"], wrap=hooked,
                                      extra={"pids_file": pf, "until": entered, "wrote": wrote},
                                      env_extra={"HOOK_TABLE_ENTERED": entered, "HOOK_TABLE_WAIT": wrote})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("logfile-strict", evs))
        res, (_, not_run) = results(evs), adds_up(evs)
        case("logfile-strict", code == 101 and os.path.exists(wrote) and res.get("m::a") == ["failed"]
             and not mine(evs, "m::a") and "m::b" not in res and not mine(evs, "m::b") and res.get("m::c") == ["failed"]
             and by_silence(evs, "m::c") and not_run == 0,
             f"exit {code}, m::a {res.get('m::a')} (the runner's {len(mine(evs, 'm::a'))}), m::b {res.get('m::b')} (the "
             f"runner's {len(mine(evs, 'm::b'))}), m::c {res.get('m::c')} by its bound {by_silence(evs, 'm::c')}, "
             f"not_run {not_run}, {secs:.1f} s")

        # A failed result with a message (should_panic) comes from its own event on stdout, never
        # from the --logfile, whose message can span lines: libtest's text for a wrong panic message
        # ends its first line with the word "string", and here a selected test is named `string`
        # and never ends. Its silence bound fails it, by name; tests::wrong_msg reads failed, once,
        # from libtest's own event, and not_run is 0.
        pf = os.path.join(td, "word-pids")
        code, out, err, secs, _ = run(td, {"string": "hang", "tests::wrong_msg": "msgfail"},
                                      [*JSON, "--test-threads", "2"], extra={"pids_file": pf})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("logfile-message-word-is-a-test", evs))
        res, (_, not_run) = results(evs), adds_up(evs)
        case("logfile-message-word-is-a-test", code == 101 and res.get("string") == ["failed"]
             and by_silence(evs, "string") and res.get("tests::wrong_msg") == ["failed"]
             and not mine(evs, "tests::wrong_msg") and not_run == 0,
             f"exit {code}, string {res.get('string')} by its bound {by_silence(evs, 'string')}, tests::wrong_msg "
             f"{res.get('tests::wrong_msg')} (the runner's {len(mine(evs, 'tests::wrong_msg'))}), not_run {not_run}, "
             f"{secs:.1f} s")

        # An entry of the --logfile whose newline has not come when the runner reads it at the cutoff
        # (libtest writes `ok NAME`, its time and its newline in separate writes). m::a never ends;
        # m::b writes `ok m::b`, and its newline and its event only during stop(); the run budget
        # passes in between. The entry is whole: m::b is a selected test, and no other selected test's
        # name begins with it. So m::b is not named (its event is after the cutoff: no result), and
        # m::a is failed by the budget.
        def entry_run(name, tests, extra, env):
            pf, until, wrote = (os.path.join(td, f"{name}-{n}") for n in ("pids", "until", "wrote"))
            code, out, err, secs, _ = run(td, tests, [*JSON, "--test-threads", "2"], cfg="long.toml", wrap=hooked,
                                          extra={"pids_file": pf, "until": until, "wrote": wrote, **extra},
                                          env_extra={"LIBTEST_BOUND_RUN_BUDGET": "5", "HOOK_CLOCK_FILE": pf,
                                                     **{k: v.replace("@UNTIL", until).replace("@WROTE", wrote)
                                                        for k, v in env.items()}})
            clean_up([pid_of(pf, "binary")])
            evs = events(out)
            stops.append((name, evs))
            return code, evs, os.path.exists(wrote), secs

        during_stop = {"HOOK_TABLE_ENTERED": "@UNTIL", "HOOK_TABLE_WAIT": "@WROTE"}
        code, evs, wrote, secs = entry_run("entry-newline", {"m::a": "hang", "m::b": "lognl"}, {},
                                           {"HOOK_CLOCK_TEXT": "logged m::b", **during_stop})
        res, (_, not_run) = results(evs), adds_up(evs)
        case("logfile-entry-before-its-newline", code == 101 and wrote and "m::b" not in res and not mine(evs, "m::b")
             and res.get("m::a") == ["failed"] and by_budget(evs, "m::a") and not_run == 0,
             f"exit {code}, newline written during stop() {wrote}, m::b {res.get('m::b')} (the runner's "
             f"{len(mine(evs, 'm::b'))}), m::a {res.get('m::a')} by the budget {by_budget(evs, 'm::a')}, not_run "
             f"{not_run}, {secs:.1f} s")

        # The same where the entry's name begins another selected test's name: `ok m::a` may be the
        # start of `ok m::a_b`. The runner then waits once for what comes after it. Where m::a_b's
        # entry was written so (`ok m::a`, the rest of its name only during stop()), nothing comes:
        # m::a, which never ends, is not counted finished and is failed by the budget, and so is
        # m::a_b, whose entry is not whole. Where m::a passed and its newline comes while the runner
        # waits, m::a counts finished and is not named; m::a_b, which never ends, is failed.
        code, evs, wrote, secs = entry_run("entry-prefix", {"m::a": "hang", "m::a_b": "lognl"}, {"name_cut": 4},
                                           {"HOOK_CLOCK_TEXT": "logged m::a_b", **during_stop})
        res, (_, not_run) = results(evs), adds_up(evs)
        part = (code == 101 and wrote and res.get("m::a") == ["failed"] and by_budget(evs, "m::a")
                and res.get("m::a_b") == ["failed"] and by_budget(evs, "m::a_b") and not_run == 0)
        detail = (f"part of m::a_b's name: exit {code}, m::a {res.get('m::a')}, m::a_b {res.get('m::a_b')}, "
                  f"not_run {not_run}; ")
        code, evs, wrote, secs = entry_run("entry-prefix-ended", {"m::a": "lognl", "m::a_b": "hang"}, {},
                                           {"HOOK_CLOCK_TEXT": "logged m::a|running m::a_b",
                                            "HOOK_TAIL_ENTERED": "@UNTIL", "HOOK_TAIL_WAIT": "@WROTE"})
        res, (_, not_run) = results(evs), adds_up(evs)
        ended = (code == 101 and wrote and "m::a" not in res and not mine(evs, "m::a")
                 and res.get("m::a_b") == ["failed"] and by_budget(evs, "m::a_b") and not_run == 0)
        case("logfile-entry-prefix-of-another", part and ended,
             f"{detail}m::a's newline during the wait: exit {code}, newline written {wrote}, m::a {res.get('m::a')} "
             f"(the runner's {len(mine(evs, 'm::a'))}), m::a_b {res.get('m::a_b')}, not_run {not_run}")

        # The tail's time has begun (`ok m::a <0.100s>`, its newline not written yet): m::a's name has
        # ended, so the entry counts with no wait, although m::a begins m::a_b's name. m::a is not
        # named (its event comes only after the cutoff), the runner never waits for the tail, and m::a_b,
        # which never ends, is failed by the budget.
        tail_hook = os.path.join(td, "time-begun-tail")
        code, evs, wrote, secs = entry_run("entry-time-begun", {"m::a": "lognl", "m::a_b": "hang"}, {"log_time": True},
                                           {"HOOK_CLOCK_TEXT": "logged m::a|running m::a_b",
                                            "HOOK_TAIL_ENTERED": tail_hook, "HOOK_TAIL_SECS": "0"})
        res, (_, not_run) = results(evs), adds_up(evs)
        waited = os.path.exists(tail_hook)
        case("logfile-entry-time-begun", code == 101 and "m::a" not in res and not mine(evs, "m::a") and not waited
             and res.get("m::a_b") == ["failed"] and by_budget(evs, "m::a_b") and not_run == 0,
             f"exit {code}, m::a {res.get('m::a')} (the runner's {len(mine(evs, 'm::a'))}), the tail waited for "
             f"{waited}, m::a_b {res.get('m::a_b')} by the budget {by_budget(evs, 'm::a_b')}, not_run {not_run}, "
             f"{secs:.1f} s")

        # A tail that ends with a test's name already reported can only be a longer name being
        # written (libtest writes a test's entry once): m::a passed, its entry whole, and m::ab's entry
        # stands at `ok m::a` when the silence bound passes. That is progress, with no wait for it: the
        # run goes on, m::ab's entry and event come once the decision is over, and libtest ends its own
        # record (exit 0, nothing of the runner's).
        tail_hook, closed, wrote = (os.path.join(td, f"reported-name-{n}") for n in ("tail", "closed", "wrote"))
        code, out, err, secs, _ = run(td, {"m::a": "pass", "m::ab": "lognl"}, [*JSON, "--test-threads", "1"],
                                      wrap=hooked, extra={"until": closed, "wrote": wrote, "name_cut": 4},
                                      env_extra={"HOOK_CLOSED_MAKE": closed, "HOOK_TAIL_ENTERED": tail_hook,
                                                 "HOOK_TAIL_SECS": "0"})
        res = results(events(out))
        waited = os.path.exists(tail_hook)
        case("logfile-tail-of-a-reported-name", code == 0 and os.path.exists(closed) and res.get("m::a") == ["ok"]
             and res.get("m::ab") == ["ok"] and not waited and "libtest-bound" not in out,
             f"exit {code}, a decision came {os.path.exists(closed)}, m::a {res.get('m::a')}, m::ab "
             f"{res.get('m::ab')}, the tail waited for {waited}, the runner's text {'libtest-bound' in out}, "
             f"{secs:.1f} s")

        # In a silence stop, a --logfile entry still being written is progress, once until libtest next
        # reports a test started or finished: libtest is writing. `ok m::a` (m::a begins m::a_b's
        # name) has no newline when m::a_b's silence bound passes; nothing comes within the wait, so it
        # does not count, but the run goes on. Its newline and event come once that decision is over:
        # m::a reads ok, from its own event, not named, and at the next silence bound m::a_b, which
        # never ends, is failed by it. Once only: where the entry never moves (`ok m::a` is the start
        # of m::a_b's entry, whose rest never comes, and m::a never ends), the next silence bound stops
        # the binary, both are failed by it, and the reason gives the whole silence, from m::a_b's
        # start: at least two bounds (4 s).
        pf, closed, wrote = (os.path.join(td, f"tail-progress-{n}") for n in ("pids", "closed", "wrote"))
        code, out, err, secs, _ = run(td, {"m::a": "lognl", "m::a_b": "hang"}, [*JSON, "--test-threads", "2"],
                                      wrap=hooked, extra={"pids_file": pf, "until": closed, "wrote": wrote},
                                      env_extra={"HOOK_CLOSED_MAKE": closed})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("entry-tail-progress", evs))
        res = results(evs)
        moved = (code == 101 and os.path.exists(wrote) and res.get("m::a") == ["ok"] and not mine(evs, "m::a")
                 and res.get("m::a_b") == ["failed"] and by_silence(evs, "m::a_b"))
        detail = (f"exit {code}, m::a's newline written {os.path.exists(wrote)}, m::a {res.get('m::a')} (the "
                  f"runner's {len(mine(evs, 'm::a'))}), m::a_b {res.get('m::a_b')} by its bound "
                  f"{by_silence(evs, 'm::a_b')}, {secs:.1f} s")
        pf, until, wrote = (os.path.join(td, f"tail-stuck-{n}") for n in ("pids", "until", "wrote"))
        code, out, err, secs, _ = run(td, {"m::a": "hang", "m::a_b": "lognl"}, [*JSON, "--test-threads", "2"],
                                      extra={"pids_file": pf, "until": until, "wrote": wrote, "name_cut": 4})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("entry-tail-stuck", evs))
        res = results(evs)
        why = [e.get("stdout", "") for e in evs if e.get("name") == "m::a_b" and e.get("event") == "failed"]
        quiet = re.search(r"had reported no test for (\d+) s", why[0]) if why else None
        stuck = (code == 101 and res.get("m::a") == res.get("m::a_b") == ["failed"] and by_silence(evs, "m::a")
                 and by_silence(evs, "m::a_b") and quiet is not None and int(quiet.group(1)) >= 4)
        case("logfile-unended-entry-is-progress", moved and stuck,
             f"{detail}; the entry never moving: exit {code}, m::a {res.get('m::a')}, m::a_b {res.get('m::a_b')}, "
             f"the silence in the reason {quiet.group(1) if quiet else None} s (at least 4), {secs:.1f} s")

        # The grace is one bound for each silence, however the entry grows: m::aaaa's entry grows one
        # byte of its name after each decision (`ok m::a`, `ok m::aa`, `ok m::aaa`), each the name of a
        # selected test that never ends, and never finishes. The first silence bound gives one more
        # bound; the second stops the binary, two decisions in all, and all four are failed by it. The
        # entry has grown (`grew 1`, which the fake writes after the byte) before the second decision
        # begins: that decision waits for the marker (HOOK_AWAIT_GROWN), so a fake slow between the
        # byte and the marker cannot fail the case, and an entry that never grows does (no marker).
        # The cap is tested on a moving entry, which a grace for each place would extend again.
        pf, closes = (os.path.join(td, f"tail-grows-{n}") for n in ("pids", "closes"))
        code, out, err, secs, _ = run(td, {"m::a": "hang", "m::aa": "hang", "m::aaa": "hang", "m::aaaa": "loggrow"},
                                      [*JSON, "--test-threads", "4"], wrap=hooked,
                                      extra={"pids_file": pf, "name_cut": 4, "grow_file": closes},
                                      env_extra={"HOOK_CLOSED_LOG": closes, "HOOK_AWAIT_GROWN": "1"})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("entry-grows", evs))
        res = results(evs)
        try:
            marks = open(closes).read().splitlines()
        except OSError:
            marks = []
        decisions = marks.count("closed")
        deciding = [i for i, m in enumerate(marks) if m == "deciding"]
        grew_first = "grew 1" in marks and len(deciding) > 1 and marks.index("grew 1") < deciding[1]
        hung = ("m::a", "m::aa", "m::aaa", "m::aaaa")
        case("logfile-growing-entry-one-grace", code == 101 and decisions == 2 and grew_first
             and all(res.get(n) == ["failed"] and by_silence(evs, n) for n in hung),
             f"exit {code}, decisions {decisions} (2 expected), grown before the second {grew_first} ({marks}), "
             f"{[(n, res.get(n)) for n in hung]}, {secs:.1f} s")

        # A decision that a report ends spends no grace. At the first silence bound the --logfile
        # holds, written as that decision begins, m::done's whole entry and then `ok m::a`, the start
        # of m::aaa's entry (m::a and m::aa begin its name). m::done's result ends that silence, so
        # the unfinished entry gives no grace there. After that decision the entry grows to
        # `ok m::aa`, and at the next bound it gives that silence its one grace: a third decision
        # stops the binary, and m::a, m::aa and m::aaa are failed by their bound, m::done not named.
        pf, closes, until, wrote = (os.path.join(td, f"grace-kept-{n}") for n in ("pids", "closes", "until", "wrote"))
        code, out, err, secs, _ = run(td, {"m::a": "hang", "m::aa": "hang", "m::aaa": "loggrow", "m::done": "hang"},
                                      [*JSON, "--test-threads", "4"], wrap=hooked,
                                      extra={"pids_file": pf, "name_cut": 4, "grow_file": closes, "grow_max": 1,
                                             "done": "m::done", "until": until, "wrote": wrote},
                                      env_extra={"HOOK_CLOSED_LOG": closes, "HOOK_CLOSE_ENTERED": until,
                                                 "HOOK_CLOSE_WAIT": wrote})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("grace-kept", evs))
        res = results(evs)
        try:
            marks = open(closes).read().splitlines()
        except OSError:
            marks = []
        decisions = marks.count("closed")
        hung = ("m::a", "m::aa", "m::aaa")
        case("grace-not-spent-by-a-report", code == 101 and os.path.exists(wrote) and decisions == 3
             and all(res.get(n) == ["failed"] and by_silence(evs, n) for n in hung) and "m::done" not in res,
             f"exit {code}, decisions {decisions} (3 expected: {marks}), {[(n, res.get(n)) for n in hung]}, "
             f"m::done {res.get('m::done')}, {secs:.1f} s")

        # Bytes the binary wrote before it exited are read, however late the runner comes to them:
        # the runner reads nothing until the binary has exited, and its clock passes the deadline for
        # a child holding the pipe at once. The record is the binary's, byte for byte but each event's
        # exec_time (a run alone gives the bytes to compare), and the exit code its own.
        def timeless(text):
            return re.sub(r'"exec_time": [0-9.]+', '"exec_time": T', text)

        one = [*JSON, "--test-threads", "1"]
        code_alone, out_alone, _, _, _ = run(td, {"m::a": "pass", "m::b": "fail"}, one, runner_on=False)
        code, out, err, secs, _ = run(td, {"m::a": "pass", "m::b": "fail"}, one, wrap=hooked,
                                      env_extra={"HOOK_UNREAD_AT_EXIT": "5"})
        same = timeless(out) == timeless(out_alone) and "suite" in out_alone
        case("finish-reads-what-the-binary-wrote", code == code_alone == 101 and same,
             f"exit {code} (alone {code_alone}), output {len(out)} B, the binary's alone {len(out_alone)} B, "
             f"the same {same}, {secs:.1f} s")

        # The event on the line not yet ended at a decision is read before the silence is checked
        # again: m::sp fails with a message (its --logfile entry is not read), and its event is whole
        # but its newline has not come when its silence bound
        # passes. The event ends the silence: the run goes on, m::sp's newline comes once the decision
        # is over, and libtest ends its own record (exit 101, its own suite end, nothing of the
        # runner's).
        quiet, closed = os.path.join(td, "unended-quiet"), os.path.join(td, "unended-closed")
        code, out, err, secs, _ = run(td, {"m::sp": "msgnonl"}, [*JSON, "--test-threads", "1"], wrap=hooked,
                                      extra={"until": closed},
                                      env_extra={"HOOK_QUIET_FILE": quiet, "HOOK_CLOSED_MAKE": closed})
        evs = events(out)
        res, ends = results(evs), suite_ends(evs)
        own_end = len(ends) == 1 and "not_run" not in ends[0]
        case("unended-event-before-recheck", code == 101 and os.path.exists(quiet) and res.get("m::sp") == ["failed"]
             and own_end and "libtest-bound" not in out,
             f"exit {code}, the decision began {os.path.exists(quiet)}, m::sp {res.get('m::sp')}, libtest's own suite "
             f"end {own_end}, the runner's text {'libtest-bound' in out}, {secs:.1f} s")

        # That reading does not start a test again: m::b's started event has no newline (m::a's has),
        # and both never end. The silence bound still passes (the started event is read once, not at
        # each decision): both are failed by it.
        pf = os.path.join(td, "startnonl-pids")
        code, out, err, secs, _ = run(td, {"m::a": "hang", "m::b": "startnonl"}, [*JSON, "--test-threads", "2"],
                                      extra={"pids_file": pf})
        clean_up([pid_of(pf, "binary")])
        evs = events(out)
        stops.append(("started-unended", evs))
        res = results(evs)
        case("unended-started-keeps-the-bound", code == 101 and res.get("m::a") == res.get("m::b") == ["failed"]
             and by_silence(evs, "m::a") and by_silence(evs, "m::b"),
             f"exit {code}, m::a {res.get('m::a')} by its bound {by_silence(evs, 'm::a')}, m::b {res.get('m::b')} by "
             f"its bound {by_silence(evs, 'm::b')}, {secs:.1f} s")

        # libtest's own record of frozen_job_list_forks_test (sami-checks run 49711649884, job
        # 153142531728, log lines 5776 to 5806: 14 tests, one failed), replayed without its suite
        # end, the run budget passing then. The runner's record must be what the Rust row reads as
        # whole, 14 planned and 14 reported, also when a child's text comes before one result event,
        # no newline between, and the child's line goes on after it: the row reads that event
        # (untangle()), and the runner adds nothing of its own but its suite end. sc.py reads the
        # record as FAIL (its counts are the suite end's, one test failed), 13 passed and 1 failed.
        replay = os.path.join(here, "fixtures", "frozen-job-list-forks-test.jsonl")
        replayed = [ev["name"] for ev in map(json.loads, open(replay))
                    if ev.get("type") == "test" and ev.get("event") == "started"]
        for name, around in (("replay-real-record", None),
                             ("replay-event-after-child-text", ["a_lastpipe_pipelines_job_ends_with_its_last_stage",
                                                                "a child's text: ", "the rest of the child's line"])):
            pf = os.path.join(td, f"pids-{name}")
            code, out, err, secs, _ = run(td, {n: "replayed" for n in replayed}, [*JSON], cfg="long.toml",
                                          extra={"pids_file": pf, "replay": replay, "replay_wrap": around},
                                          wrap=hooked, env_extra={"LIBTEST_BOUND_RUN_BUDGET": "5", "HOOK_CLOCK_FILE": pf,
                                                                  "HOOK_CLOCK_TEXT": "replayed"})
            clean_up([pid_of(pf, "binary")])
            evs = events(out)
            stops.append((name, evs))
            record = rust_record(out)
            sc = sc_reads(out, code)
            sc_read = (sc["status"], sc["passed"], sc["failed"], len(sc["failures"]))
            case(name, code == 101 and len(replayed) == 14 and record == (14, 14, "failed")
                 and sc_read == ("FAIL", 13, 1, 1),
                 f"exit {code}, tests in the record {len(replayed)}; the Rust row: planned, reported, suite end "
                 f"{record}; sc.py: status, passed, failed, failures {sc_read} ({sc['note']!r})")

        # A binary that lives on after libtest's own suite end, past the 2 s silence bound, then exits
        # 0: libtest reported every test, so the runner does not stop it for a silence, also when it
        # could not read a result (m::a's ignored event, which carries a message, is cut, so the
        # --logfile cannot be read from its entry on, and m::b's event is cut too): exit 0, nothing of
        # the runner's. With m::a's event whole (the --logfile is read past its entry), and with the
        # binary exiting at once, the same.
        runs = []
        for first, linger in (("ignoredmsgcut", 6), ("ignoredmsg", 6), ("ignoredmsgcut", 0)):
            code, out, err, secs, _ = run(td, {"m::a": first, "m::b": "split"}, [*JSON, "--test-threads", "1"],
                                          extra={"linger": linger})
            runs.append((code, "libtest-bound:" in out, round(secs, 1)))
        case("binary-lives-past-its-suite-end", all(c == 0 and not mine for c, mine, _ in runs),
             f"(exit, the runner's text in the record, s) with m::a's event cut and 6 s after the suite end, "
             f"with it whole, and with no time after it: {runs}")

        # SIGKILL to the caller's process group (`timeout -k`, Bazel after SIGTERM's grace) reaches
        # the runner but no process in the binary's group: the guard stops the binary and its
        # descendants when the runner dies. The runner leads a group here, as the caller's.
        def kill_callers_group(name, wait_for, need, stdin_closed=False):
            pf = os.path.join(td, f"pids-kill-{name}")
            spec, log = write_spec(td, {**base, "m::spawner": "spawnhang"}, {"pids_file": pf})

            def setup():
                os.setpgrp()
                if stdin_closed:
                    os.close(0)

            p = subprocess.Popen([sys.executable, runner, "--nextest-config", os.path.join(td, "long.toml"),
                                  "--package", "pkg", "--", fake, *JSON, "--test-threads", "1"], env=env_for(spec, log),
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                                 preexec_fn=setup)
            pids, stopped = {}, False
            try:
                # As in sigterm_run, the host's load sets how long the start takes, so the wait counts
                # no polls: it ends once the pid is there, once the runner has ended, or after 120 s. A
                # pid in `need` that was never written fails the case by its name.
                waited = time.monotonic()
                while not pid_of(pf, wait_for) and p.poll() is None and time.monotonic() - waited < 120:
                    time.sleep(0.05)
                # A runner that ended by itself first (it could not start the binary, or exited early)
                # fails the case by its exit status: poll() has reaped it, so its group may be gone,
                # and the case sends it no SIGKILL. One that ends between poll() and the SIGKILL is a
                # zombie in its group still, so the SIGKILL reaches the group; its exit status is not
                # SIGKILL's, and fails the case the same way.
                if p.poll() is None:
                    os.killpg(p.pid, signal.SIGKILL)
                    p.wait(timeout=10)
                    time.sleep(0.5)  # a descendant the binary started as it was killed has recorded itself
                pids = {k: pid_of(pf, k) for k in ("binary", "child", "orphan")}
                started = [v for v in pids.values() if v]
                stopped = p.returncode == -signal.SIGKILL and all(pids[k] for k in need) and wait_gone(started, 5.0)
            finally:
                if p.poll() is None:
                    p.kill()
                left = clean_up([v for v in pids.values() if v] or [pid_of(pf, "binary")])
            early = "" if p.returncode == -signal.SIGKILL else (f"the runner ended by itself (exit {p.returncode}) before "
                                                                f"the SIGKILL to its group; ")
            return stopped, f"{early}pids {pids}, left running after SIGKILL to the runner's group {left}"

        # Once as soon as the binary has started; once while a test runs with its descendants, which
        # must all have been there to be stopped.
        case("caller-group-killed-at-start", *kill_callers_group("at-start", "binary", ("binary",)))
        everyone = ("binary", "child", "orphan")
        case("caller-group-killed-mid-test", *kill_callers_group("mid-test", "orphan", everyone))

        # The runner dies at a chosen point, and the guard stops the binary and each process below it,
        # also one in a session of its own. The runner leads a session here, as under Bazel. Its group
        # gets SIGKILL once kill_at() is true; without kill_at the runner ends by itself.
        def guard_stops(name, hooks, kill_at=None, until=None, cfg="nextest.toml", need=everyone):
            pf = os.path.join(td, f"pids-{name}")
            spec, log = write_spec(td, {**base, "m::spawner": "spawnhang"},
                                   {"pids_file": pf, **({"until": until} if until else {})})
            p = subprocess.Popen([sys.executable, *hooked, "--nextest-config", os.path.join(td, cfg),
                                  "--package", "pkg", "--", fake, *JSON, "--test-threads", "1"],
                                 env=env_for(spec, log, hooks), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 stdin=subprocess.DEVNULL, preexec_fn=os.setsid)
            pids, reached, stopped = {}, kill_at is None, False
            try:
                if kill_at is not None:
                    end = time.monotonic() + 60
                    while not reached and time.monotonic() < end:
                        time.sleep(0.05)
                        reached = bool(kill_at(pf))
                    os.killpg(p.pid, signal.SIGKILL)
                p.wait(timeout=60)
                binary = pid_of(pf, "binary")
                if binary:
                    wait_gone([binary], 30.0)
                pids = {k: pid_of(pf, k) for k in everyone}
                stopped = (reached and p.returncode == -signal.SIGKILL and all(pids[k] for k in need)
                           and wait_gone([v for v in pids.values() if v], 10.0))
            except subprocess.TimeoutExpired:
                stopped = False
            finally:
                if p.poll() is None:
                    p.kill()
                left = clean_up([v for v in pids.values() if v] or [pid_of(pf, "binary")])
            case(name, stopped, f"the point reached {reached}, exit {p.returncode}, pids {pids}, left running {left}")

        # At the first read of the process table in the runner's stop(), which has reached nothing yet,
        # and at its second, where the binary and its descendants are halted. The guard's first read
        # takes 2 s, as on a host with a large process table: a binary that died meanwhile would leave
        # its descendants to init.
        for name, read in (("caller-group-killed-during-stop", "1"), ("caller-group-killed-once-halted", "2")):
            entered = os.path.join(td, f"stop-entered-{read}")
            guard_stops(name, {"HOOK_TABLE_ENTERED": entered, "HOOK_TABLE_SECS": "120", "HOOK_TABLE_READ": read,
                               "HOOK_GUARD_SECS": "2"}, kill_at=lambda _, f=entered: os.path.exists(f))
        # After each of the first three SIGKILLs of the runner's stop(), of four: to the binary, its two
        # descendants and the group's leader. The guard's first read waits 1 s, so that each process the
        # runner's death ends has ended by then: until it has, the table still shows it as a parent.
        for n in ("1", "2", "3"):
            guard_stops(f"runner-killed-after-its-kill-{n}", {"HOOK_END_AT_KILL": n, "HOOK_GUARD_SECS": "1"})
        # The binary starts a child in a session of its own after the guard's first read, before the
        # guard acts on it.
        read = os.path.join(td, "guard-read")
        guard_stops("child-started-after-the-guards-read",
                    {"HOOK_GUARD_READ_ENTERED": read, "HOOK_GUARD_READ_WAIT": os.path.join(
                        td, "pids-child-started-after-the-guards-read"), "HOOK_GUARD_READ_TEXT": "child "},
                    kill_at=lambda pf: pid_of(pf, "binary"), until=read, cfg="long.toml", need=("binary", "child"))
        # The binary would start that child once the guard is about to kill: it is halted by then. The
        # guard's second read waits 1 s, so that a process killed before it has ended by then: until it
        # has, the table still shows it as its child's parent.
        kill = os.path.join(td, "guard-kill")
        guard_stops("halted-before-the-guards-kill",
                    {"HOOK_KILL_ENTERED": kill, "HOOK_KILL_WAIT": os.path.join(td, "pids-halted-before-the-guards-kill"),
                     "HOOK_KILL_TEXT": "child ", "HOOK_KILL_SECS": "2", "HOOK_GUARD_AGAIN_SECS": "1"},
                    kill_at=lambda pf: pid_of(pf, "binary"), until=kill, cfg="long.toml", need=("binary",))

        # A caller that closed stdin: the guard's pipe must not land on fd 0, where the guard puts
        # /dev/null (the guard would read the run's end there and quit before the binary starts, or
        # stop it). A healthy run passes, and the guard still stops the binary at a caller-group kill.
        code, out, err, secs, _ = run(td, {**base, "m::slow2": "slow:2"}, [*JSON], cfg="long.toml", stdin_closed=True)
        guarded, detail = kill_callers_group("stdin-closed", "orphan", everyone, stdin_closed=True)
        case("stdin-closed", code == 0 and results(events(out)).get("m::slow2") == ["ok"] and guarded,
             f"exit {code}, m::slow2 {results(events(out)).get('m::slow2')}; {detail}")

        # A child holding stdout open after the binary exits does not hold the runner.
        code, out, err, secs, _ = run(td, {**base, "m::orphan": "orphan"}, [*JSON])
        case("child-holds-stdout", code == 0 and secs < 15, f"exit {code}, {secs:.1f} s")

        # Not asked for JSON: the command runs as it is, with nothing added.
        code, out, err, _, argv_log = run(td, base, ["--test-threads", "2"])
        code0, out0, err0, _, _ = run(td, base, ["--test-threads", "2"], runner_on=False)
        case("no-json", code == code0 == 0 and out == out0 and err == err0 == ""
             and not [a for a in argv_log if "--list" in a],
             f"exit {code}, same output {out == out0}, stderr {err.strip()!r}")

        # Text that is not an event passes through; the stall's record starts on a line of its own.
        code, out, err, _, _ = run(td, {**base, "m::stuck": "hang"}, [*JSON], extra={"plain_lines": True})
        evs = events(out)
        stops.append(("plain-lines", evs))
        lines_ok = all(line.startswith("{") or line == "a child's line" for line in out.splitlines() if line)
        case("plain-lines", code == 101 and "a child's line" in out and lines_ok, f"exit {code}")

        # The config reader: the forms the file uses, as tomllib reads them; a form it does not take
        # stops the runner, naming the line, before anything runs.
        spec = importlib.util.spec_from_file_location("libtest_bound", runner)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        try:
            import tomllib
        except ImportError:
            tomllib = None
        paths = [os.path.join(td, "nextest.toml"), os.path.join(td, "short.toml")] + ([tree_config] if tree_config else [])
        same = []
        for p in paths:
            mine = mod.read_config(p)
            if tomllib:
                with open(p, "rb") as f:
                    same.append(mine == tomllib.load(f))
        case("config-reader", all(same) and (not tree_config or tomllib is None or len(same) == 3),
             f"files {len(paths)}, as tomllib reads them {same if tomllib else 'no tomllib here'}")
        with open(os.path.join(td, "odd.toml"), "w") as f:
            f.write('[profile.default]\nslow-timeout = { period = "1s", terminate-after = 2 }\n'
                    'default-filter = [\n  "all()",\n]\n')
        code, out, err, _, argv_log = run(td, base, [*JSON], cfg="odd.toml")
        case("config-unknown-form", code not in (0, 101) and "odd.toml:3" in err and not argv_log,
             f"exit {code}, stderr {err.strip()[:120]!r}, binary runs {len(argv_log)}")

        # Each `failed` event the runner writes names its cause in "stopped_by" (for the gvisor-absent
        # composition's retry reading, which leaves out only an "outer" event of a retry that ended
        # with 124 or 143): "outer" where SIGTERM stopped the runner, "budget" where the run passed
        # its run budget, "stall" where libtest reported nothing past a test's silence bound; a
        # failure libtest reported itself never carries the key. m::bad fails on its own here before
        # m::stuck's bound stops the binary. Over every run stopped above, too: a runner event always
        # carries one of the three, and libtest's own events never the key.
        pf = os.path.join(td, "cause-pids")
        code, out, err, secs, _ = run(td, {"m::bad": "fail", "m::stuck": "hang"}, [*JSON, "--test-threads", "1"],
                                      extra={"pids_file": pf})
        clean_up([pid_of(pf, "binary")])
        own_evs = events(out)

        def causes(evs):
            return sorted({e.get("stopped_by", "-") for e in evs if e.get("type") == "test"
                           and str(e.get("stdout", "")).startswith("libtest-bound:")})

        by_case = dict(stops)
        want = {"outer-stop": ["outer"], "wall-sigterm": ["outer"], "run-budget-crossed": ["budget"],
                "hang-named": ["stall"]}
        got_causes = {k: causes(by_case.get(k, [])) for k in want}
        own_marked = [e.get("name") for _, evs in [*stops, ("cause", own_evs)] for e in evs
                      if e.get("type") == "test" and "stopped_by" in e
                      and not str(e.get("stdout", "")).startswith("libtest-bound:")]
        unmarked = [(name, e.get("name")) for name, evs in [*stops, ("cause", own_evs)] for e in evs
                    if str(e.get("stdout", "")).startswith("libtest-bound:") and e.get("type") == "test"
                    and e.get("stopped_by") not in ("outer", "budget", "stall")]
        bad_own = [e for e in own_evs if e.get("name") == "m::bad" and e.get("event") == "failed"]
        case("stopped-by-names-the-cause", got_causes == want and causes(own_evs) == ["stall"] and len(bad_own) == 1
             and "stopped_by" not in bad_own[0] and not own_marked and not unmarked,
             f"causes by case {got_causes} (want {want}); here m::stuck {causes(own_evs)}, m::bad's own failure "
             f"{[sorted(e) for e in bad_own]}; libtest's events with the key {own_marked}; runner events without "
             f"a cause {unmarked}")

        # The runner never writes a result that libtest reported: in the record of every run it
        # stopped above, each event that carries the runner's name is a `failed` of a test whose
        # stdout starts with its note, and no test the runner failed has another result there.
        wrong = []
        for name, evs in stops:
            res = results(evs)
            for e in evs:
                if "libtest-bound" not in str(e.get("stdout", "")):
                    continue
                own = e.get("type") == "test" and e.get("event") == "failed" and e["stdout"].startswith("libtest-bound:")
                if not own or res.get(e.get("name")) != ["failed"]:
                    wrong.append((name, e.get("name"), e.get("event"), res.get(e.get("name"))))
        failed_by_runner = sum(str(e.get("stdout", "")).startswith("libtest-bound:") for _, evs in stops for e in evs)
        expected = {"hang-named", "once-each", "run-budget-crossed", "outer-stop", "odd-process-name", "cut-event",
                    "late-result-stays-failed", "late-event-after-plain-text", "cutoff", "logfile-read-at-cutoff",
                    "close-reads-only-its-snapshot", "logfirst", "notblamed", "event-whole-at-cutoff", "logfile-strict",
                    "runner-events-in-libtest-form", "replay-real-record", "replay-event-after-child-text", "plain-lines",
                    "logfile-message-word-is-a-test", "entry-newline", "entry-prefix", "entry-prefix-ended",
                    "entry-time-begun", "entry-tail-progress", "started-unended", "entry-tail-stuck",
                    "entry-grows", "grace-kept", "wall-sigterm", "wall-silence", "table-fallback", "late-check", "no-proc", "extra-mark",
                    "slow-exit-sigterm", "slow-exit-silence", "snapshot-slow-sigterm", "snapshot-slow-silence"}
        read = [name for name, _ in stops]
        case("runner-writes-only-failures", sorted(read) == sorted(expected) and failed_by_runner > 0 and not wrong,
             f"stopped runs read {len(read)} of {len(expected)} (missing {sorted(expected - set(read))}), failures "
             f"the runner wrote {failed_by_runner}, events of the runner's that are not a failure of its own {wrong}")
    print(f"SELFTEST {good} of {total} cases as expected")
    return 0 if good == total else 1


if __name__ == "__main__":
    sys.exit(main())
