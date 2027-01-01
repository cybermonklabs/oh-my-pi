#!/usr/bin/env python3
"""A stand-in for a libtest binary, for libtest-bound.py's controls.

FAKE_SPEC names a JSON file: {"tests": {name: behaviour}, "segv_after": n?, "plain_lines": bool?,
"pids_file": path?, "setsid": bool?, "until": path?, "until2": path?, "wrote": path?, "half": path?,
"replay": path?, "replay_wrap": [name, prefix, continuation]?, "prompt": text?, "before": text?,
"cuts": [at]?, "linger": seconds?, "split_at": at?, "child_line": text?, "name_cut": at?, "log_time": bool?,
"grow_file": path?, "grow_max": n?, "done": name?, "report_stamps": path?, "start_after": path or [path, ...]?,
"start_seen": path?}.
Behaviours: "pass", "fail", "slow:S" (passes after S s), "hang" (never ends),
"lockhang" (takes the process's lock and never ends), "lock" (takes the lock, passes), "ignored",
"orphan" (passes, leaving a child that holds stdout open for 30 s), "split" (passes; a child's bytes
cut its result event in two on stdout, as a child writing to the same pipe can, just after its
test's name, or at the byte "split_at" gives; the child's line is "child_line" or a default),
"spawnhang" (starts a `sleep 300` in a session of its own and, through a shell that exits at once, a
`sleep 300` left in the binary's process group, then never ends; with "until", both once that file
exists), "namehang" (starts a
`sleep 300` in the binary's process group whose name, the kernel's comm, is ODD, then never ends),
"until" (notes "waiting <its name>", waits until the file "until" names exists, passes, and then
makes the file "wrote" names), "promptuntil" (first writes a child's prompt with no newline,
"prompt" or a default, then as "until", its result's event after the text "before" gives),
"untilcut" (as "until", its result's event cut as "split" cuts it), "snapshot" (notes "waiting <its
name>"; once the file "until" exists writes a child's line, then the file "half", then once the file
"until2" exists passes, then the file "wrote"), "loguntil2" (notes "waiting <its name>"; once the
file "until" exists writes its result to the logfile and notes "logged <its name>", then once the
file "until2" exists its event on stdout, then the file "wrote"), "msgfail" (fails as a should_panic
test whose panic message is not the one expected: its logfile entry is libtest's three lines, the
user's text escaped in the second, `"needs m::c\\nok m::c"`, the name at the end of the third; its
event whole), "ignoredlate" (ignored with the one-line message `needs <the next test's name>`: writes
its logfile entry and notes "logged <its name>", then once the file "until" exists its event on
stdout, then the file "wrote"), "ignoredmsg" (ignored, its ignore message three lines whose second
ends with the name of the test after it, written to the logfile as libtest writes it),
"ignoredmsgcut" (as "ignoredmsg", its event cut at the byte "cuts" gives first, or after its test's
name), "nonewline" (writes its result to the logfile, then its event on stdout with no newline,
as pipe backpressure or a short write can leave an event; notes "half <its name>", then never
ends), "lognl" (passes: writes `ok <its name>` to the logfile, with "log_time" then its time
` <0.100s>`, and notes "logged <its name>"; then once the file "until" exists the entry's newline,
its event on stdout and the file "wrote", as libtest writes an entry's parts in separate writes;
with "name_cut", the first write ends that many bytes into its name and the second holds the rest
of it), "loggrow" (writes `ok ` and its name's first "name_cut" bytes to the logfile, then one more
byte of its name each time the file "grow_file" has one more line `closed`, appending `grew <n>` to
that file and noting it, up to all but its name's last byte, or "grow_max" bytes; with "done", it
first waits until the file "until" exists, writes the whole entry `ok <done>` of that test, then
its own start, then makes the file "wrote"; never ends), "startnonl" (its
started event on stdout has no newline; then never ends) and "msgnonl" (fails as "msgfail" does,
its event on stdout, longer than 1 KiB, with no newline; notes "half <its name>", then once the
file "until" exists writes the newline). With linger the binary lives that
long after its suite end. With setsid the binary first leaves its process group for a session of
its own. With replay (a file of libtest's own record, one event per line), the binary writes that
record but its suite end, each result's logfile line first, and with replay_wrap the event of that
test's result after the child's text prefix, with no newline between, and the child's continuation
on the next line; then notes "replayed" and never ends.
Events are written as libtest writes them: `{ "type": ..., ... }`, one space inside each brace.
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
its Python has no os.waitid (macOS before Python 3.13: no status is read at all), a test that never
ends "running <its name>" once libtest's started event for it is on stdout, and a test that waits
for a file "waiting <its name>". With report_stamps, the file gets "started <name> <time>" just before
each test's started event is written, and "result <name> <time>" just before the first write of each
result that result() writes (its logfile entry, else its event): time.monotonic(), this machine's
clock, which every process reads the same. A reader of the binary's reports reads each one after
its stamp, however late the report reaches it. With start_after (a path, or a list of paths), a run
(not a --list) writes nothing on stdout, after noting its pid, until each file it names exists; with
start_seen as well, it then writes to that file, before any report, a JSON list of what each of
those files held when the wait ended.
"""
import json
import os
import signal
import subprocess
import sys
import threading
import time

# A process name as /proc/PID/stat holds it: a space, a ")" and a byte that is no UTF-8, as
# omp-builtins' proc_snapshot tests name theirs (`p\377q`).
ODD = b"p) q\xff"


def lt(ev):
    """An event as libtest's JSON formatter writes it (library/test/src/formatters/json.rs)."""
    return "{ " + ", ".join(f"{json.dumps(k)}: {json.dumps(v)}" for k, v in ev.items()) + " }"


def result_event(name, ev, t0, **more):
    return lt({"type": "test", "name": name, "event": ev, "exec_time": round(time.monotonic() - t0, 3), **more})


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
    write(lt(ev) + "\n")


def log_result(text):
    """A result's logfile entry as libtest writes it (console.rs, write_log_result): `<status> <name>`
    in one write, then its newline in another."""
    if log:
        log.write(text)
        log.flush()
        log.write("\n")
        log.flush()


def note(line):
    if spec.get("pids_file"):
        with open(spec["pids_file"], "a") as f:
            f.write(line + "\n")


def stamp(kind, name):
    if spec.get("report_stamps"):
        with open(spec["report_stamps"], "a") as f:
            f.write(f"{kind} {name} {time.monotonic():.6f}\n")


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
    import shutil
    import tempfile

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


if spec.get("setsid"):
    os.setsid()
note(f"binary {os.getpid()}")
if spec.get("start_after"):
    waits = spec["start_after"] if isinstance(spec["start_after"], list) else [spec["start_after"]]
    while not all(os.path.exists(w) for w in waits):
        time.sleep(0.02)
    if spec.get("start_seen"):
        # What each file held when the wait ended, before any report: its reader compares it with what
        # the file holds in the end, so a file made before its content was whole shows.
        seen = []
        for w in waits:
            try:
                with open(w) as f:
                    seen.append(f.read())
            except OSError as e:
                seen.append(f"unread: {e}")
        with open(spec["start_seen"], "w") as f:
            json.dump(seen, f)
if spec.get("replay"):
    replay_wrap = spec.get("replay_wrap")
    for raw in open(spec["replay"]):
        raw = raw.rstrip("\n")
        ev = json.loads(raw)
        if ev.get("type") == "suite" and ev.get("event") != "started":
            continue
        if ev.get("type") == "test" and ev.get("event") in ("ok", "failed", "ignored"):
            log_result(f"{ev['event']} {ev['name']}")
            if replay_wrap and ev["name"] == replay_wrap[0]:
                write(replay_wrap[1] + raw + "\n" + replay_wrap[2] + "\n")
                continue
        write(raw + "\n")
    note("replayed")
    while True:
        time.sleep(3600)
emit({"type": "suite", "event": "started", "test_count": len(names)})
results = {"ok": 0, "failed": 0, "ignored": 0}
gate = threading.Semaphore(int(opts.get("--test-threads", "4")))


def cut_line(line, at=None):
    """line on stdout cut in two by a child's line, as a child writing to the same pipe can: at the
    byte at, or (None) just after its test's name, which the first part then still holds."""
    at = line.index('"event"') if at is None else at
    write(line[:at] + "\n" + spec.get("child_line", "a child's line") + "\n" + line[at:] + "\n")


def result(name, ev, t0, split=False, log_text=None, wrap=("", "")):
    """The test's result: its entry in the logfile (log_text, or none when it is ""), then its event
    on stdout, between wrap's two texts, or cut in two by a child's line (split)."""
    stamp("result", name)
    if log_text != "":
        log_result(f"{ev} {name}" if log_text is None else log_text)
    line = result_event(name, ev, t0)
    if split:
        cut_line(line, spec.get("split_at"))
    else:
        write(wrap[0] + line + wrap[1] + "\n")
    results[ev] += 1
    gate.release()


def wait_for(key):
    while not os.path.exists(spec[key]):
        time.sleep(0.02)


def run(name):
    b = tests[name]
    t0 = time.monotonic()
    if b == "ignored" and "--ignored" not in flags and "--include-ignored" not in flags:
        return result(name, "ignored", t0)
    if b in ("hang", "lockhang", "spawnhang", "namehang", "startnonl", "loggrow"):
        if b == "loggrow":
            if spec.get("done"):
                wait_for("until")
                log.write(f"ok {spec['done']}\n")
                log.flush()
            cut = spec["name_cut"]
            log.write(f"ok {name[:cut]}")
            log.flush()
            if spec.get("done"):
                open(spec["wrote"], "w").close()
            for n in range(1, min(len(name) - cut, spec.get("grow_max", len(name)) + 1)):
                while True:
                    try:
                        with open(spec["grow_file"]) as f:
                            if sum(line == "closed\n" for line in f) >= n:
                                break
                    except OSError:
                        pass
                    time.sleep(0.02)
                log.write(name[cut + n - 1])
                log.flush()
                note(f"grew {n}")
                with open(spec["grow_file"], "a") as f:
                    f.write(f"grew {n}\n")
        if b == "lockhang":
            lock.acquire()
        if b == "spawnhang":
            if spec.get("until"):
                wait_for("until")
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
    if b == "promptuntil":
        write(spec.get("prompt", "a child's prompt: "))
    if b == "loguntil2":
        note(f"waiting {name}")
        wait_for("until")
        log_result(f"ok {name}")
        note(f"logged {name}")
        wait_for("until2")
        write(result_event(name, "ok", t0) + "\n")
        results["ok"] += 1
        open(spec["wrote"], "w").close()
        gate.release()
        return
    if b == "msgfail":
        # libtest's text for a should_panic test whose panic message lacks the expected string
        # (library/test/src/test_result.rs), the message escaped as Debug prints it.
        return result(name, "failed", t0, log_text=('failed: panic did not contain expected string\n'
                                                    '      panic message: "needs m::c\\nok m::c"\n'
                                                    f' expected substring: "bang" {name}'))
    if b == "ignoredlate":
        following = names[names.index(name) + 1]
        log_result(f"ignored: needs {following} {name}")
        note(f"logged {name}")
        wait_for("until")
        write(lt({"type": "test", "name": name, "event": "ignored", "message": f"needs {following}"}) + "\n")
        results["ignored"] += 1
        open(spec["wrote"], "w").close()
        gate.release()
        return
    if b in ("ignoredmsg", "ignoredmsgcut"):
        after = names[names.index(name) + 1:]
        msg = f"first line\nmention {after[0]}\nlast line"
        log_result(f"ignored: {msg} {name}")
        line = lt({"type": "test", "name": name, "event": "ignored", "message": msg})
        if b == "ignoredmsgcut":
            cut_line(line, (spec.get("cuts") or [None])[0])
        else:
            write(line + "\n")
        results["ignored"] += 1
        gate.release()
        return
    if b == "lognl":
        cut = len(name) if spec.get("name_cut") is None else spec["name_cut"]
        log.write(f"ok {name[:cut]}")
        log.flush()
        if spec.get("log_time"):
            log.write(" <0.100s>")
            log.flush()
        note(f"logged {name}")
        wait_for("until")
        log.write(f"{name[cut:]}\n")
        log.flush()
        write(result_event(name, "ok", t0) + "\n")
        results["ok"] += 1
        open(spec["wrote"], "w").close()
        gate.release()
        return
    if b == "msgnonl":
        log_result('failed: panic did not contain expected string\n      panic message: "boom"\n'
                   f' expected substring: "bang" {name}')
        msg = 'panic did not contain expected string\n      panic message: "boom"\n expected substring: "bang"'
        write(result_event(name, "failed", t0, message=msg, stdout="x" * 1500))
        note(f"half {name}")
        wait_for("until")
        write("\n")
        results["failed"] += 1
        gate.release()
        return
    if b == "nonewline":
        log_result(f"ok {name}")
        write(result_event(name, "ok", t0))
        note(f"half {name}")
        while True:
            time.sleep(3600)
    if b == "snapshot":
        note(f"waiting {name}")
        wait_for("until")
        write("a child's line\n")
        open(spec["half"], "w").close()
        wait_for("until2")
        result(name, "ok", t0)
        open(spec["wrote"], "w").close()
        return
    if b in ("until", "promptuntil", "untilcut"):
        note(f"waiting {name}")
        wait_for("until")
    result(name, "failed" if b == "fail" else "ok", t0, split=(b in ("split", "untilcut")),
           wrap=(spec.get("before", ""), "") if b == "promptuntil" else ("", ""))
    if b in ("until", "promptuntil", "untilcut"):
        open(spec["wrote"], "w").close()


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
    stamp("started", name)
    if tests[name] == "startnonl":
        write(lt({"type": "test", "event": "started", "name": name}))
    else:
        emit({"type": "test", "event": "started", "name": name})
    t = threading.Thread(target=run, args=(name,), daemon=True)
    t.start()
    workers.append(t)
for t in workers:
    t.join()
emit({"type": "suite", "event": "failed" if results["failed"] else "ok", "passed": results["ok"],
      "failed": results["failed"], "ignored": results["ignored"], "measured": 0,
      "filtered_out": len(tests) - len(names), "exec_time": round(time.monotonic() - started, 3)})
time.sleep(spec.get("linger", 0))
sys.exit(101 if results["failed"] else 0)
