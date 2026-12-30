"""The REACH probe: does WHO, as root of a user namespace of its own, run the obash this job built?

usage: python3 reach-probe.py <path to obash> <the sha256 the job recorded for it>
       python3 reach-probe.py --selftest
Writes one line: "reaches <path>: sha256 <digest> (run by <route>), <n> features: <list>" or
"does not reach <path>: <why>".

What runs must be what was hashed. The file is opened once, without following a link (O_NOFOLLOW)
and without waiting for a writer (O_NONBLOCK), and fstat must call it a regular file with an
execute permission for this user, as the kernel answers it for the path: access(X_OK), on a mount
without noexec. Then the kernel must exec the path itself, as this user: access(X_OK) and the
mount flag answer only part of what an exec asks, and a file another process holds open for
writing passes both while its exec fails (ETXTBSY). That child is killed as soon as the kernel
starts it, and nothing it prints is read: the exec only asks the kernel whether the tests' own
exec of the path can start.
Its bytes are copied into a memfd that is then sealed against writes, growth,
shrinking and further seals (F_SEAL_WRITE, F_SEAL_GROW, F_SEAL_SHRINK, F_SEAL_SEAL). The digest is
taken from the sealed bytes, and the program run is that memfd, by execveat(AT_EMPTY_PATH), else
/proc/<pid>/fd/N. Nobody can change sealed bytes, so the digest is the digest of what ran.

A kernel that refuses the memfd, its seals, or both ways of running it gets the file's own
descriptor instead, bracketed by two fstat samples: fstat, hash, run, hash, fstat. Every change to
the file moves its ctime, so an edit made after the first sample shows in the last, and the bytes
must hash the same both times. One edit stays unseen on this route: one whose write and revert
both fall inside the tick of ctime that the first sample read. The line names the route, and the
fallback route also says why the sealed copy did not run.

No reading comes from a run of the path: a run by the path can run another file than the one
hashed (a directory above it swapped while it runs), so a kernel that runs neither descriptor
gives no reading. The
run has a bound (BOUND seconds) that holds until the child is reaped: a child that closes its
output and stays alive is killed at the bound and gives no answer.

A version line proved too little (any bash prints one), and a text match on the feature list
proved too little as well: partial or malformed output holding the marker passed, and so did
another program printing the list. So the output must decode whole, as JSON, into obash's shape
(a list of feature names holding "job-control"), and the digest must be the one the job recorded
for the binary it built.

This file is the same text in .github/platform-checks (the platform-checks leg) and
.github/sami-checks (the gVisor rows); the two must not drift.
"""
import errno
import fcntl
import hashlib
import json
import os
import select
import signal
import subprocess
import sys
import tempfile
import time

# obash's own feature names (SUPPORTED in crates/pi-shell/src/bin/obash/main.rs). The answer must
# hold each of these: a list of two words, one of them the marker, is no obash feature list.
MARKERS = ("trap", "kill", "job-control")
BOUND = 20


def run_it(program, fd):
    """obash's answer to --supported, or None when it did not answer inside the bound. subprocess.run
    holds the bound until the child exits, and kills it at the bound."""
    try:
        return subprocess.run([program, "--supported"], capture_output=True, text=True, timeout=BOUND, pass_fds=(fd,))
    except subprocess.TimeoutExpired:
        return None


class Answer:
    """What run_fd gives back, shaped like subprocess.run's result."""

    def __init__(self, returncode, stdout, stderr):
        self.returncode, self.stdout, self.stderr = returncode, stdout, stderr


def run_fd(fd):
    """obash's answer to --supported, run from the descriptor itself with execveat(AT_EMPTY_PATH)
    (os.execve of an fd): no /proc, no name. None when it did not answer inside the bound, which
    holds until the child is reaped: one that closed both pipes and stays alive is killed at the
    bound. Raises OSError when the kernel refuses the call, which is the signal to try /proc.
    gVisor runs it (measured on both gVisor legs of run 52634280586: `execveat on a descriptor: yes`)."""
    out_r, out_w = os.pipe()
    err_r, err_w = os.pipe()
    pid = os.fork()
    if pid == 0:  # the child: its own exit codes say what happened, since it cannot report back
        try:
            os.dup2(out_w, 1)
            os.dup2(err_w, 2)
            for f in (out_r, out_w, err_r, err_w):
                os.close(f)
            os.execve(fd, ["obash", "--supported"], os.environ)
        except OSError as e:
            os._exit(200 + min(e.errno or 0, 50))
        os._exit(199)
    os.close(out_w)
    os.close(err_w)
    chunks = {out_r: [], err_r: []}
    deadline = time.monotonic() + BOUND
    open_fds = [out_r, err_r]
    while open_fds:
        left = deadline - time.monotonic()
        if left <= 0:
            break
        ready, _, _ = select.select(open_fds, [], [], left)
        for f in ready:
            block = os.read(f, 1 << 16)
            if block:
                chunks[f].append(block)
            else:
                open_fds.remove(f)
                os.close(f)
    for f in open_fds:
        os.close(f)
    done, status = 0, 0
    while not open_fds:  # both pipes ended; the child is reaped under the same deadline
        done, status = os.waitpid(pid, os.WNOHANG)
        if done or time.monotonic() >= deadline:
            break
        time.sleep(0.01)
    if not done:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        return None
    code = os.waitstatus_to_exitcode(status)
    if 200 <= code <= 250:
        raise OSError(code - 200, "the kernel refused execveat on the descriptor")
    return Answer(code, chunks[out_r] and b"".join(chunks[out_r]).decode("utf-8", "replace") or "",
                  chunks[err_r] and b"".join(chunks[err_r]).decode("utf-8", "replace") or "")


def exec_refusal(path):
    """The kernel's own answer to an exec of the path by this process: the OSError it refuses with,
    or None when it starts the program. subprocess reports the child's exec error itself. A program
    the kernel started is killed at once and reaped, and nothing it printed is read: no reading comes
    from this run. The REACH_SELFTEST_ variables are not passed on, so a stand-in does not act on
    them before it is killed."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("REACH_SELFTEST_")}
    try:
        child = subprocess.Popen([path, "--supported"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, env=env)
    except OSError as e:
        return e
    child.kill()
    try:
        child.wait(timeout=BOUND)
    except subprocess.TimeoutExpired:
        return OSError(errno.ETIME, f"the program it started was killed and did not end within {BOUND} s")
    return None


def run_by_descriptor(fd):
    """(the answer, the route) of running fd by execveat, else by /proc/<pid>/fd/N. Raises OSError
    naming both refusals: there is no route by name."""
    try:
        return run_fd(fd), "execveat"
    except OSError as no_execveat:
        try:
            return run_it(f"/proc/{os.getpid()}/fd/{fd}", fd), "/proc"
        except OSError as no_proc:
            raise OSError(f"execveat: {no_execveat}; /proc/<pid>/fd: {no_proc}") from None


def digest_of(fd):
    """The sha256 of every byte of fd, read by offset (the descriptor's own offset is not used)."""
    digest, off = hashlib.sha256(), 0
    while True:
        block = os.pread(fd, 1 << 20, off)
        if not block:
            return digest.hexdigest()
        digest.update(block)
        off += len(block)


def sealed_copy(fd):
    """A memfd holding the bytes of fd, sealed against writes, growth, shrinking and further seals.
    It is not close-on-exec, so a script's interpreter can read it as /dev/fd/N. Raises OSError where
    the kernel, or this Python, has no memfd or no seals: the caller then takes the fallback route."""
    if not hasattr(os, "memfd_create") or not hasattr(fcntl, "F_ADD_SEALS"):
        raise OSError(38, "this Python has no memfd_create or no file seals")
    seals = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
    m = os.memfd_create("obash", os.MFD_ALLOW_SEALING)
    try:
        off = 0
        while True:
            block = os.pread(fd, 1 << 20, off)
            if not block:
                break
            view = memoryview(block)
            while view:
                view = view[os.write(m, view):]
            off += len(block)
        fcntl.fcntl(m, fcntl.F_ADD_SEALS, seals)
        if fcntl.fcntl(m, fcntl.F_GET_SEALS) & seals != seals:
            raise OSError(0, "the seals did not hold")
    except OSError:
        os.close(m)
        raise
    return m


def overflow_ids():
    """(uid, gid) an id this user namespace does not map reads as (65534 unless the kernel says)."""
    ids = []
    for name in ("overflowuid", "overflowgid"):
        try:
            ids.append(int(open(f"/proc/sys/kernel/{name}").read()))
        except (OSError, ValueError):
            ids.append(65534)
    return tuple(ids)


def may_run(st, uid, gid, groups, overflow=(65534, 65534)):
    """Whether the kernel lets this caller exec a file with this stat, as it decides for the path. Root
    (uid 0) needs any execute bit, but only over a file whose owner and group its namespace maps (an
    unmapped id reads as the overflow id); anyone else, and root over an unmapped file, is judged by the
    one class the kernel picks: the owner's when the caller owns the file, else the group's when the
    caller is in the file's group, else other's. That class must hold an execute bit. The sealed copy
    has a mode of its own. The probe credits by the kernel's own answer (access(X_OK) and the mount's
    ST_NOEXEC, in reading_fd); this is the model of that answer, and the selftest checks the two agree
    on every mode a test directory can make."""
    mode = st.st_mode
    if uid == 0 and st.st_uid != overflow[0] and st.st_gid != overflow[1]:
        return bool(mode & 0o111)
    if st.st_uid == uid:
        return bool(mode & 0o100)
    if st.st_gid == gid or st.st_gid in groups:
        return bool(mode & 0o010)
    return bool(mode & 0o001)


def identity(st):
    """What must not change from the first sample (before any byte is read) to the last (after the
    second hash): the file, its length and the moment its metadata last changed. A write moves
    st_ctime_ns and no user call sets it back, so an edit made after the first sample shows in the
    last unless its write and its revert both fall inside the tick of ctime the first one read."""
    return (st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns)


def said(what):
    return f"device {what[0]} inode {what[1]}, {what[2]} bytes, ctime {what[3]}"


def not_built(got, want):
    return f"it is not the obash this job built: it holds sha256 {got}, the build wrote {want}"


def answer(r, got, by):
    if r is None:
        return f"it did not answer --supported within {BOUND} s"
    out = (r.stdout or "") + (r.stderr or "")
    if r.returncode != 0:
        return f"exit {r.returncode}: {out.strip()[:200] or 'no output'}"
    try:
        features = json.loads(r.stdout)
    except ValueError as e:
        return f"it exited 0 and its answer to --supported is no JSON ({e}): {out.strip()[:200] or 'no output'}"
    if not isinstance(features, list) or not features or not all(isinstance(f, str) and f for f in features):
        return f"it exited 0 and its answer to --supported is no list of feature names: {r.stdout.strip()[:200]}"
    missing = [m for m in MARKERS if m not in features]
    if missing:
        return (f"it exited 0 and its feature list is no obash list: it holds none of {missing}: "
                f"{r.stdout.strip()[:200]}")
    return None, got, features, by


def reading(path, want):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as e:
        return f"the kernel refused it: {e}"
    try:
        return reading_fd(fd, want, path)
    finally:
        os.close(fd)


def reading_fd(fd, want, path):
    first = os.fstat(fd)  # the first sample, before any byte is read
    if not stat_is_regular(first.st_mode):
        # Before any read: open() on a directory succeeds, and reading one raises instead of
        # giving a reading, so the kind is read from the descriptor itself first.
        return f"it is no regular file (mode {oct(first.st_mode)})"
    # Both routes: neither the sealed copy nor the file's descriptor is a reading of a path this user
    # may not exec. access(X_OK) as this user (its class rule, capabilities and namespace mapping;
    # may_run is the model of it the selftest checks) and the mount's noexec name the common reasons.
    # The kernel's own exec of the path (exec_refusal) answers the rest: a file another process holds
    # open for writing passes both and is refused (ETXTBSY), and so are a missing interpreter and a
    # format the kernel cannot run. The path must still name the opened file after the questions.
    uid, gid = os.geteuid(), os.getegid()
    try:
        allowed = os.access(path, os.X_OK, effective_ids=os.access in os.supports_effective_ids)
        noexec = bool(os.fstatvfs(fd).f_flag & os.ST_NOEXEC)
    except OSError as e:
        return f"this user's exec of the path could not be checked: {e}"
    if noexec:
        return "it is on a noexec mount: the kernel refuses an exec of the path, so no copy of it is a reading"
    if not allowed:
        return (f"this user may not run it: mode {oct(first.st_mode & 0o7777)}, owner {first.st_uid}:{first.st_gid}, "
                f"and this process is {uid}:{gid}; access(X_OK) refuses the path, so no copy of it is a reading")
    refused = exec_refusal(path)
    try:
        now = os.stat(path, follow_symlinks=False)
    except OSError as e:
        return f"this user's exec of the path could not be checked: {e}"
    if (now.st_dev, now.st_ino) != (first.st_dev, first.st_ino):
        return (f"the path no longer holds the file that was opened: device {now.st_dev} inode {now.st_ino}, "
                f"the opened file is device {first.st_dev} inode {first.st_ino}")
    if refused is not None:
        return (f"the kernel refuses an exec of the path as this user ({refused}), so no copy of it is a reading "
                f"of what the tests run")
    if not want:
        # An empty expected digest used to skip the comparison, so a leg whose sha256sum failed
        # read "reaches" for any file at that path and pc.py credited a PASS.
        return "no expected digest: this leg recorded no sha256 for the binary it built"
    if len(want) != 64 or any(c not in "0123456789abcdef" for c in want.lower()):
        return f"the expected digest is no sha256: {want[:80]!r}"
    try:
        m = sealed_copy(fd)
    except OSError as e:
        m, why_not = None, f"no sealed copy: {e}"
    if m is not None:
        try:
            got = digest_of(m)
            if got != want:
                return not_built(got, want)
            try:
                r, how = run_by_descriptor(m)
            except OSError as e:
                why_not = f"the sealed copy ran by neither route: {e}"
            else:
                return answer(r, got, f"sealed copy by {how}")
        finally:
            os.close(m)
    # The fallback: the file's own descriptor, bracketed by the first sample above and the last
    # below (fstat, hash, run, hash, fstat). The line says why the sealed copy did not run.
    note = "; " + why_not.replace("(", "[").replace(")", "]")
    got = digest_of(fd)
    if got != want:
        return not_built(got, want)
    try:
        r, how = run_by_descriptor(fd)
    except OSError as e:
        return (f"the kernel ran the hashed descriptor by neither route ({e}), and a run by name is no reading: "
                f"that route cannot tie the program that ran to the digest{note}")
    if r is None:
        return answer(r, got, "")
    again = digest_of(fd)
    last = os.fstat(fd)
    if identity(last) != identity(first):
        return f"the file changed while it ran: {said(identity(first))} became {said(identity(last))}"
    if again != got:
        return f"the file changed while it ran: {got} became {again}"
    return answer(r, got, f"descriptor by {how}{note}")


def stat_is_regular(mode):
    return (mode & 0o170000) == 0o100000


def selftest():
    """The probe's own rows, on stand-in obash scripts (REAL and EVIL, the same size, each naming
    itself as its last feature) in a directory of its own. Each row has its control."""
    global run_fd, run_it, identity, sealed_copy, BOUND, digest_of
    real = {"run_fd": run_fd, "run_it": run_it, "identity": identity, "sealed_copy": sealed_copy, "BOUND": BOUND,
            "digest_of": digest_of}
    real_fstat, real_fstatvfs, real_memfd = os.fstat, os.fstatvfs, getattr(os, "memfd_create", None)

    def stand_in(name):
        return ("#!/bin/sh\n"
                "if [ \"${REACH_SELFTEST_MODE:-}\" = stall ]; then exec >&- 2>&-; exec sleep 10; fi\n"
                f"echo '[\"trap\", \"kill\", \"job-control\", \"{name}\"]'\n"
                "if [ -n \"${REACH_SELFTEST_EDIT:-}\" ]; then printf '#' >> \"$REACH_SELFTEST_EDIT\"; fi\n"
                "exit 0\n")

    good, bad_text = stand_in("real"), stand_in("evil")
    digest = hashlib.sha256(good.encode()).hexdigest()
    rows = []
    with tempfile.TemporaryDirectory() as tmp:
        prog = os.path.join(tmp, "obash")

        def put(text):
            with open(prog, "r+" if os.path.exists(prog) else "w") as f:
                f.seek(0)
                f.write(text)
                f.truncate()

        def no_execveat(fd):
            raise OSError(38, "execveat refused for this row")

        def no_proc(program, fd):
            if program.startswith("/proc/"):
                raise OSError(13, "/proc refused for this row")
            return real["run_it"](program, fd)

        def no_seal(fd):
            raise OSError(22, "no seals for this row")

        def ctime_blind(st):
            return (st.st_dev, st.st_ino)

        def swapped(fn):
            # EVIL is in the file while the program runs, and REAL is back before anything after it.
            def wrapper(*a):
                put(bad_text)
                try:
                    return fn(*a)
                finally:
                    put(good)
            return wrapper

        def fstat_edit(fd):
            # The sample-order case: EVIL lands just before the second fstat, REAL is back just
            # after the third (an order that compares the second with the third sees nothing).
            fstat_edit.calls += 1
            if fstat_edit.calls == 2:
                put(bad_text)
            st = real_fstat(fd)
            if fstat_edit.calls == 3:
                put(good)
            return st

        tick = {"ctime": 0, "edited": False}

        class Ticked:
            """A stat whose ctime is the tick of the last write in a two-tick model: the first sample
            reads tick 0, and the edit and its revert both land in tick 1."""
            def __init__(self, st):
                self.st_dev, self.st_ino, self.st_size, self.st_mode = st.st_dev, st.st_ino, st.st_size, st.st_mode
                self.st_uid, self.st_gid, self.st_ctime_ns = st.st_uid, st.st_gid, tick["ctime"]

        def fstat_ticks(fd):
            return Ticked(real_fstat(fd))

        def digest_then_edit(fd):
            # The two-tick case: EVIL lands just after the first hash and is put back after the run,
            # before the second hash, both inside tick 1. A baseline taken after the first hash sees
            # tick 1 both times; the first sample, before the hash, read tick 0.
            got_ = real["digest_of"](fd)
            if tick["arm"] and not tick["edited"]:
                put(bad_text)
                tick["ctime"], tick["edited"] = 1, True
            return got_

        def run_it_then_revert(program, fd):
            try:
                return real["run_it"](program, fd)
            finally:
                if tick["edited"]:
                    put(good)

        def run_fd_then_revert(fd):
            # The same revert on the execveat route, so the row reads one model whichever route runs.
            try:
                return real["run_fd"](fd)
            finally:
                if tick["edited"]:
                    put(good)

        def noexec_mount(fd):
            class V:
                f_flag = os.ST_NOEXEC
            return V()

        real_popen = subprocess.Popen

        class BusyPopen(real_popen):
            """subprocess.Popen as a kernel that refuses an exec of prog (ETXTBSY) would give it, for a
            kernel that runs a file held open for writing (Linux 6.11.0-6.11.10 and 6.12.0-6.12.1)."""
            def __init__(self, args, *a, **kw):
                if list(args)[:1] == [prog]:
                    raise OSError(errno.ETXTBSY, "Text file busy (injected: this kernel runs a file held open for writing)", prog)
                super().__init__(args, *a, **kw)

        cases = (
            ("the sealed copy reaches the stand-in (the control)", {}, {}, "reaches (run by sealed copy by execveat) real"),
            ("with neither descriptor route the name route gives no reading, and the line names it",
             {"run_fd": no_execveat, "run_it": no_proc}, {}, "the kernel ran the hashed descriptor by neither route"),
            ("what runs is what was hashed: a program swapped in for the run and back does not reach as EVIL",
             {"identity": ctime_blind, "run_fd": "swap", "run_it": "swap"}, {}, "reaches (run by sealed copy by execveat) real"),
            ("  its control: the same blind sample, nothing swapped", {"identity": ctime_blind}, {},
             "reaches (run by sealed copy by execveat) real"),
            ("sample order: with no sealed copy, an edit before the second fstat put back after the third is no reach of EVIL",
             {"sealed_copy": no_seal, "fstat": True}, {}, "the file changed while it ran"),
            ("  its control: no sealed copy and no edit reaches by the file's descriptor", {"sealed_copy": no_seal}, {},
             "reaches (run by descriptor by /proc; no sealed copy: [Errno 22] no seals for this row) real"),
            ("the bound holds until the child is reaped: one that closes its output and stays alive is no answer",
             {"BOUND": 3}, {"REACH_SELFTEST_MODE": "stall"}, "it did not answer --supported within 3 s"),
            ("  its control: the same bound, an ordinary answer reaches", {"BOUND": 3}, {}, "reaches (run by sealed copy by execveat) real"),
            ("with no sealed copy, an edit the ctime sample cannot see is caught by the digest after the run",
             {"sealed_copy": no_seal, "identity": ctime_blind}, {"REACH_SELFTEST_EDIT": prog}, "the file changed while it ran: " + digest),
            ("  its control: no sealed copy, the same blind sample and no edit reaches", {"sealed_copy": no_seal, "identity": ctime_blind},
             {}, "reaches (run by descriptor by /proc; no sealed copy: [Errno 22] no seals for this row) real"),
            ("mode 0655 as its owner: the owner's class has no execute bit, so the sealed copy is no reading",
             {"mode": 0o655}, {}, "this user may not run it: mode 0o655"),
            ("  its control: mode 0755 reaches", {"mode": 0o755}, {}, "reaches (run by sealed copy by execveat) real"),
            ("  its control: mode 0644 is refused", {"mode": 0o644}, {}, "refused"),
            ("a noexec mount: the kernel refuses an exec of the path, so the sealed copy is no reading",
             {"fstatvfs": noexec_mount}, {}, "it is on a noexec mount"),
            ("two ticks, no sealed copy: an edit after the first hash put back before the second, in one tick, is no reach of EVIL",
             {"sealed_copy": no_seal, "ticks": True, "arm": True, "digest_of": digest_then_edit, "run_it": run_it_then_revert,
              "run_fd": run_fd_then_revert}, {},
             "the file changed while it ran"),
            ("  its control: the same two-tick model and no edit reaches",
             {"sealed_copy": no_seal, "ticks": True, "arm": False, "digest_of": digest_then_edit, "run_it": run_it_then_revert,
              "run_fd": run_fd_then_revert}, {},
             "reaches (run by descriptor by /proc; no sealed copy: [Errno 22] no seals for this row) real"),
            ("a Python with no memfd_create takes the file's descriptor, and says why",
             {"no_memfd": True}, {}, "reaches (run by descriptor by /proc; no sealed copy: [Errno 38] this Python has no memfd_create"),
            ("a file held open for writing: access(X_OK) allows it, the kernel refuses its exec (ETXTBSY), so the sealed copy "
             "is no reading", {"writer": True}, {}, "the kernel refuses an exec of the path as this user ([Errno 26] Text file busy"),
            ("  its control: the writer closed, the same file reaches", {}, {}, "reaches (run by sealed copy by execveat) real"),
        )
        for name, patch, env, want in cases:
            put(good)
            os.chmod(prog, patch.get("mode", 0o755))
            run_fd = swapped(real["run_fd"]) if patch.get("run_fd") == "swap" else patch.get("run_fd", real["run_fd"])
            run_it = swapped(real["run_it"]) if patch.get("run_it") == "swap" else patch.get("run_it", real["run_it"])
            digest_of = patch.get("digest_of", real["digest_of"])
            tick.update(ctime=0, edited=False, arm=patch.get("arm", False))
            if patch.get("ticks"):
                os.fstat = fstat_ticks
            if "fstatvfs" in patch:
                os.fstatvfs = patch["fstatvfs"]
            if patch.get("no_memfd") and real_memfd is not None:
                del os.memfd_create
            identity = patch.get("identity", real["identity"])
            sealed_copy = patch.get("sealed_copy", real["sealed_copy"])
            BOUND = patch.get("BOUND", real["BOUND"])
            fstat_edit.calls = 0
            if patch.get("fstat"):
                os.fstat = fstat_edit
            os.environ.update(env)
            writer, kernel = None, ""
            started = time.monotonic()
            try:
                if patch.get("writer"):
                    # The file held open for writing (no byte written), and the kernel's own answer to an
                    # exec of it read first: where it runs the file, its refusal is injected, and the
                    # row says so.
                    writer = open(prog, "r+b")
                    try:
                        subprocess.run([prog, "--supported"], capture_output=True, timeout=5)
                        kernel = " [this kernel runs a file held open for writing; its ETXTBSY is injected]"
                        subprocess.Popen = BusyPopen
                    except OSError as e:
                        kernel = f" [a direct exec here: {e.strerror}]"
                got = reading(prog, digest)
            except Exception as e:  # noqa: BLE001 - a probe that raises is a red row, never a stopped selftest
                got = f"raised {type(e).__name__}: {e}"
            finally:
                subprocess.Popen = real_popen
                if writer is not None:
                    writer.close()
                os.fstat, os.fstatvfs = real_fstat, real_fstatvfs
                if real_memfd is not None:
                    os.memfd_create = real_memfd
                for k in env:
                    os.environ.pop(k, None)
                run_fd, run_it, identity, sealed_copy, BOUND, digest_of = (
                    real[k] for k in ("run_fd", "run_it", "identity", "sealed_copy", "BOUND", "digest_of"))
            took = time.monotonic() - started
            text = got if isinstance(got, str) else f"reaches (run by {got[3]}) {got[2][-1]}"
            ok = (isinstance(got, str) if want == "refused" else text.startswith(want)) and took < 8  # the stalled child sleeps 10 s
            print(f"{'OK      ' if ok else 'MISMATCH'} reach-probe: {name}: {text[:300]}{kernel} ({took:.1f} s)")
            rows.append(ok)
    # The kernel's class rule for callers this directory cannot make: the group and other classes,
    # each refused where only another class may execute,
    # and root over a mapped and an unmapped owner (a stat with only the fields may_run reads).
    class Stat:
        def __init__(self, mode, uid, gid):
            self.st_mode, self.st_uid, self.st_gid = 0o100000 | mode, uid, gid
    rule = {"0745, a group member": may_run(Stat(0o745, 1, 7), 2, 8, {7}),
            "0754, a group member": may_run(Stat(0o754, 1, 7), 2, 8, {7}),
            "0754, other": may_run(Stat(0o754, 1, 7), 2, 8, {9}),
            "0745, other": may_run(Stat(0o745, 1, 7), 2, 8, {9}),
            "0655, the owner": may_run(Stat(0o655, 2, 7), 2, 8, set()),
            "0700, root over a mapped owner": may_run(Stat(0o700, 1, 7), 0, 0, set()),
            "0700, root over an unmapped owner": may_run(Stat(0o700, 65534, 65534), 0, 0, set())}
    # 0745 and 0754 each give the class the kernel picks no execute bit while another class has one.
    want_rule = {"0745, a group member": False, "0754, a group member": True, "0754, other": False, "0745, other": True,
                 "0655, the owner": False,
                 "0700, root over a mapped owner": True, "0700, root over an unmapped owner": False}
    ok = rule == want_rule
    print(f"{'OK      ' if ok else 'MISMATCH'} reach-probe: the exec rule picks one class (owner, else group, else other), and "
          f"root needs any execute bit over a mapped owner: {rule}")
    rows.append(ok)
    # may_run with the mount's noexec against access(X_OK), on files of this user in the test directory and,
    # where this host has one this user can write, on a noexec mount.
    dirs = [tempfile.gettempdir()]
    for line in open("/proc/mounts"):
        f = line.split()
        if len(f) > 3 and f[2] == "tmpfs" and "noexec" in f[3].split(",") and os.access(f[1], os.W_OK | os.X_OK):
            dirs.append(f[1])
            break
    disagree, seen = [], 0
    for base in dirs:
        with tempfile.TemporaryDirectory(dir=base) as tmp2:
            f = os.path.join(tmp2, "x")
            open(f, "w").close()
            fd = os.open(f, os.O_RDONLY)
            try:
                for mode in (0o755, 0o655, 0o644, 0o711, 0o700, 0o100, 0o010, 0o001, 0o610, 0o501):
                    os.chmod(f, mode)
                    model = may_run(os.fstat(fd), os.geteuid(), os.getegid(), set(os.getgroups()), overflow_ids()) and \
                        not os.fstatvfs(fd).f_flag & os.ST_NOEXEC
                    seen += 1
                    if model != os.access(f, os.X_OK):
                        disagree.append((base, oct(mode), model))
            finally:
                os.close(fd)
    ok = not disagree and seen > 0
    where = (f"and a noexec mount, {dirs[1]}" if len(dirs) > 1 else
             "and no noexec mount: none here this user can write (the noexec row above reads the refusal)")
    print(f"{'OK      ' if ok else 'MISMATCH'} reach-probe: may_run, with the mount's noexec, agrees with access(X_OK) on "
          f"{seen} files in {dirs[0]} {where}: disagreements {disagree}")
    rows.append(ok)
    return 0 if all(rows) else 1
    return 0 if all(rows) else 1


def main(argv):
    if argv[:1] == ["--selftest"]:
        return selftest()
    path = argv[0]
    want = argv[1] if len(argv) > 1 else ""
    try:
        got = reading(path, want)
    except Exception as e:  # noqa: BLE001 - an unreadable binary is a refusal, never a reach
        print(f"does not reach {path}: the probe could not read it: {type(e).__name__}: {e}")
        return 0
    if isinstance(got, str):
        print(f"does not reach {path}: {got}")
        return 0
    _, digest, features, by = got
    print(f"reaches {path}: sha256 {digest} (run by {by}), {len(features)} features: {json.dumps(features)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
