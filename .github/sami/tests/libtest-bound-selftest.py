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
import signal
import subprocess
import sys
import tempfile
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

# The runner with hooks a case sets in the environment, so that a case observes a point of the
# runner's run, not a guess about it:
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
import errno, importlib.util, os, signal, subprocess, sys, threading, time
spec = importlib.util.spec_from_file_location("libtest_bound", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
env, me = os.environ, os.getpid()
# The real calls: the hook wraps os.kill and os.killpg while the runner's stop() runs, and its own
# readings (process()) go around the wrapper.
real_kill, real_killpg = os.kill, os.killpg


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
sys.exit(mod.main(sys.argv[2:]))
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


def events(text):
    out = []
    for line in text.splitlines():
        i = line.find('{"type"')
        if i >= 0:
            try:
                out.append(json.JSONDecoder().raw_decode(line, i)[0])
            except ValueError:
                pass
    return out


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


def main():
    good = total = 0

    def case(name, cond, detail):
        nonlocal good, total
        total += 1
        good += bool(cond)
        print(f"{'ok  ' if cond else 'FAIL'} {name}: {detail}")

    with tempfile.TemporaryDirectory() as td:
        for name, d, s4 in (("nextest.toml", 2, 6), ("short.toml", 2, 2), ("long.toml", 60, 60)):
            with open(os.path.join(td, name), "w") as f:
                f.write(config(d, s4))
        base = {f"m::t{i}": "pass" for i in range(8)}
        hooked = [os.path.join(td, "hooked-runner.py"), runner]
        with open(hooked[0], "w") as f:
            f.write(HOOKED_RUNNER)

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
             and out1[len(warn):].startswith('{"type": "suite"'),
             f"exit {code} and {code1}, runner's option: warning {warn in out}; caller's: warning first "
             f"{out1.startswith(warn)}")

        # Plant 1: a hung test is killed and named in libtest's record, at its bound.
        t = {**base, "m::stuck": "hang", **{f"m::z{i}": "pass" for i in range(3)}}
        code, out, err, secs, argv = run(td, t, [*JSON, "--test-threads", "2"])
        evs = events(out)
        res, ends = results(evs), suite_ends(evs)
        named = [e for e in evs if e.get("name") == "m::stuck" and e.get("event") == "failed"]
        start = [e for e in evs if e.get("type") == "suite" and e.get("event") == "started"]
        add_up = bool(ends and start) and (ends[-1]["passed"] + ends[-1]["failed"] + ends[-1]["ignored"]
                                           + ends[-1].get("not_run", 0) == start[0]["test_count"])
        case("hang-named", code == 101 and res.get("m::stuck") == ["failed"] and named
             and "libtest-bound:" in named[0].get("stdout", "") and len(ends) == 1 and add_up and secs < 15,
             f"exit {code}, m::stuck {res.get('m::stuck')}, suite ends {len(ends)}, counts add up {add_up}, {secs:.1f} s")

        # Plant 2: a binary that dies of SIGSEGV is reported as that: its status, nothing added.
        code, out, err, _, _ = run(td, base, [*JSON], extra={"segv_after": 3})
        evs = events(out)
        case("segv-kept", code == 139 and not suite_ends(evs) and "libtest-bound:" not in out,
             f"exit {code}, suite ends {len(suite_ends(evs))}")

        # Plant 3: no test counted twice and nothing run again, around a stall. A held lock
        # stalls three threads; the fourth reports the other tests before the stall.
        t = {"m::a_hold": "lockhang", "m::b_wait": "lock", "m::c_wait": "lock", **base}
        code, out, err, _, argv = run(td, t, [*JSON, "--test-threads", "4"])
        res = results(events(out))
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
        # stall names only the test that hangs, and the record gets the cut result's event, once, so
        # that the suite end adds up (1 passed, 1 failed, 8 not run, of 10).
        code, out, err, secs, _ = run(td, {**base, "m::a_cut": "split", "m::stuck": "hang"}, [*JSON, "--test-threads", "1"])
        evs = events(out)
        res, (add_up, not_run) = results(evs), adds_up(evs)
        failed = sorted(n for n, v in res.items() if "failed" in v)
        case("cut-event", code == 101 and failed == ["m::stuck"] and res.get("m::a_cut") == ["ok"] and add_up
             and not_run == 8,
             f"exit {code}, failed {failed}, m::a_cut {res.get('m::a_cut')}, counts add up {add_up}, not_run {not_run}")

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

        # The run budget (LIBTEST_BOUND_RUN_BUDGET, from a target's BUILD.bazel env). Eight tests of
        # 0.4 s on one thread: each reports long before its 60 s bound, so only the budget can stop
        # them. Past a 1 s budget the run fails at the budget, long before its own 3.2 s: tests that
        # had not started are not_run, the target is named on stderr and in the test it was running
        # (when one was), and the counts add up. Three tests of 0.2 s under a 3 s budget, and with no
        # budget, are the binary's own run, byte for byte but its timings.
        t = {f"m::s{i}": "slow:0.4" for i in range(8)}
        one = [*JSON, "--test-threads", "1"]
        target = "//crates/pkg:pkg_test"
        cb, ob, eb, sb, _ = run(td, t, one, cfg="long.toml",
                                env_extra={"LIBTEST_BOUND_RUN_BUDGET": "1", "TEST_TARGET": target})
        evs = events(ob)
        add_up, not_run = adds_up(evs)
        why = [e.get("stdout", "") for e in evs if e.get("type") == "test" and e.get("event") == "failed"]
        named = all(w.startswith("libtest-bound:") and "past its run budget of 1 s" in w and target in w for w in why)
        case("run-budget-crossed", cb == 101 and len(why) <= 1 and named and f"{target} ran" in eb
             and "past its run budget of 1 s" in eb and add_up and (not_run or 0) >= 1,
             f"exit {cb}, failed {len(why)} named {named}, counts add up {add_up}, not_run {not_run}, {sb:.1f} s, "
             f"stderr {eb.strip()[:120]!r}")

        def bare(text):
            return re.sub(r'"exec_time": [0-9.]+', "", text)

        t = {f"m::s{i}": "slow:0.2" for i in range(3)}
        alone_code, alone_out, _, _, _ = run(td, t, one, runner_on=False)
        cu, ou, eu, _, _ = run(td, t, one, cfg="long.toml", env_extra={"LIBTEST_BOUND_RUN_BUDGET": "3", "TEST_TARGET": target})
        same_u = bare(ou) == bare(alone_out)
        case("run-budget-under", cu == alone_code == 0 and same_u and eu == "",
             f"exit {cu} (alone {alone_code}), same bytes {same_u}, stderr {eu.strip()[:80]!r}")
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

        # SIGTERM, the caller's bound for the whole run (Bazel's test timeout): the binary is stopped,
        # the record names the test it was running as stopped from outside, not by its bound, and
        # the tests that had not started are not_run.
        pf = os.path.join(td, "pids-term")
        spec, log = write_spec(td, {"m::a_run": "hang", **base}, {"pids_file": pf})
        p = subprocess.Popen([sys.executable, runner, "--nextest-config", os.path.join(td, "long.toml"), "--package",
                              "pkg", "--", fake, *JSON, "--test-threads", "1"], env=env_for(spec, log),
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL)
        binary, code, out, secs, stopped = None, "not run", b"", 0.0, False
        try:
            # The fake's test thread writes "running" after libtest's started event is on stdout.
            for _ in range(200):
                if has_line(pf, "running m::a_run"):
                    break
                time.sleep(0.05)
            binary = pid_of(pf, "binary")
            t0 = time.monotonic()
            p.send_signal(signal.SIGTERM)
            try:
                out, _ = p.communicate(timeout=20)
                code = p.returncode
            except subprocess.TimeoutExpired:
                p.kill()
                clean_up([binary])
                try:
                    out, _ = p.communicate(timeout=10)
                except subprocess.TimeoutExpired:
                    out = b""
                code = "timeout"
            secs = time.monotonic() - t0
            stopped = bool(binary) and wait_gone([binary])
        finally:
            if p.poll() is None:
                p.kill()
            clean_up([binary or pid_of(pf, "binary")])
        evs = events(out.decode())
        res, (add_up, not_run) = results(evs), adds_up(evs)
        named = [e.get("stdout", "") for e in evs if e.get("name") == "m::a_run" and e.get("event") == "failed"]
        case("outer-stop", code == 143 and res.get("m::a_run") == ["failed"] and named[0].startswith("libtest-bound:")
             and "SIGTERM" in named[0] and add_up and not_run == 8 and stopped and secs < 10,
             f"exit {code}, m::a_run {res.get('m::a_run')}, counts add up {add_up}, not_run {not_run}, "
             f"binary stopped {stopped}, {secs:.1f} s")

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

        # A process named with a space, a ")" and a byte that is no UTF-8 (pi-builtins'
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
                for _ in range(200):
                    if pid_of(pf, wait_for):
                        break
                    time.sleep(0.05)
                os.killpg(p.pid, signal.SIGKILL)
                p.wait(timeout=10)
                time.sleep(0.5)  # a descendant the binary started as it was killed has recorded itself
                pids = {k: pid_of(pf, k) for k in ("binary", "child", "orphan")}
                started = [v for v in pids.values() if v]
                stopped = all(pids[k] for k in need) and wait_gone(started, 5.0)
            finally:
                if p.poll() is None:
                    p.kill()
                left = clean_up([v for v in pids.values() if v] or [pid_of(pf, "binary")])
            return stopped, f"pids {pids}, left running after SIGKILL to the runner's group {left}"

        # Once as soon as the binary has started; once while a test runs with its descendants, which
        # must all have been there to be stopped.
        case("caller-group-killed-at-start", *kill_callers_group("at-start", "binary", ("binary",)))
        everyone = ("binary", "child", "orphan")
        case("caller-group-killed-mid-test", *kill_callers_group("mid-test", "orphan", everyone))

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
    print(f"SELFTEST {good} of {total} cases as expected")
    return 0 if good == total else 1


if __name__ == "__main__":
    sys.exit(main())
