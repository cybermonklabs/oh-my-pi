"""The REACH probe: does WHO, as root of a user namespace of its own, run the obash this job built?

usage: python3 reach-probe.py <path to obash> <the sha256 the job recorded for it>
       python3 reach-probe.py --selftest
Writes one line: "reaches <path>: ..." or "does not reach <path>: <why>".

It reads nothing by name twice: the file is opened once, without following a link (O_NOFOLLOW) and
without waiting for a writer (O_NONBLOCK), fstat must call it a regular file, the bytes of that one
descriptor are hashed, and the program run is that same descriptor: execveat(AT_EMPTY_PATH) on it,
else /proc/<pid>/fd/N. A kernel that runs neither gives no reading: a run by the path can run another
file than the one hashed (a directory above it swapped while it runs), so that route never reads
"reaches". After the run the descriptor must still be the same file (device, inode, size and ctime)
and must hash to the same digest, so the digest reported is the digest of what ran. One edit stays
unseen: one written after the hash and put back before the hash after the run, inside one tick of
the file system's ctime (the hosted legs mount the build read-only). A version line proved too
little (any bash prints one), and a text match on the feature list proved too little as well:
partial or malformed output holding the marker passed, and so did another program printing the list. So the output must decode whole, as
JSON, into obash's shape (a list of feature names holding "job-control"), and the digest must be
the one the job recorded for the binary it built.

This file is the same text in .github/platform-checks (the platform-checks leg) and
.github/sami-checks (the gVisor rows); the two must not drift.
"""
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
    """obash's answer to --supported, or None when it did not answer inside the bound."""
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
    (os.execve of an fd): no /proc, no name, so nothing can be put in the way between the hash and
    the run. None when it did not answer inside the bound. Raises OSError when the kernel has no
    such call, which is the signal to try the other routes. gVisor runs it (measured on both gVisor
    legs of run 52634280586: `execveat on a descriptor: yes`)."""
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
    if open_fds:  # it was still writing at the bound
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        return None
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    if 200 <= code <= 250:
        raise OSError(code - 200, "the kernel refused execveat on the descriptor")
    return Answer(code, chunks[out_r] and b"".join(chunks[out_r]).decode("utf-8", "replace") or "",
                  chunks[err_r] and b"".join(chunks[err_r]).decode("utf-8", "replace") or "")


def identity(st):
    """What must not change between the hash and the run: the file, its length and the moment its
    metadata last changed. A write moves st_ctime_ns, and no user call sets it back, so an edit
    that is reverted before the second read still shows here."""
    return (st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns)


def said(what):
    return f"device {what[0]} inode {what[1]}, {what[2]} bytes, ctime {what[3]}"


def reading(path, want):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as e:
        return f"the kernel refused it: {e}"
    st = os.fstat(fd)
    if not stat_is_regular(st.st_mode):
        # Before any read: open() on a directory succeeds, and reading one raises instead of
        # giving a reading, so the kind is read from the descriptor itself first.
        os.close(fd)
        return f"it is no regular file (mode {oct(st.st_mode)})"
    with open(fd, "rb", closefd=False) as fh:
        digest = hashlib.sha256()
        while True:
            block = fh.read(1 << 20)
            if not block:
                break
            digest.update(block)
    got = digest.hexdigest()
    if not want:
        # An empty expected digest used to skip the comparison, so a leg whose sha256sum failed
        # read "reaches" for any file at that path and pc.py credited a PASS.
        return "no expected digest: this leg recorded no sha256 for the binary it built"
    if len(want) != 64 or any(c not in "0123456789abcdef" for c in want.lower()):
        return f"the expected digest is no sha256: {want[:80]!r}"
    if got != want:
        return f"it is not the obash this job built: it holds sha256 {got}, the build wrote {want}"
    # The program run is the descriptor that was hashed. execveat(AT_EMPTY_PATH) runs that
    # descriptor with no name and no /proc at all, and gVisor runs it for a mapped user (measured
    # on both gVisor legs of run 52634280586), so it is the route here. A kernel without it falls
    # back to /proc/<pid>/fd/N, which gVisor refuses for a mapped user (EACCES, run 52586523264).
    # There is no third route. A run by the path can run another file than the one hashed: a reader
    # swapped a directory above it between the checks and the run, and another program ran under
    # this digest. So a kernel that runs neither descriptor route gives no reading, and says so.
    by = "descriptor by execveat"
    before = os.fstat(fd)
    try:
        r = run_fd(fd)
    except OSError as no_execveat:
        by = "descriptor by /proc"
        try:
            r = run_it(f"/proc/{os.getpid()}/fd/{fd}", fd)
        except OSError as no_proc:
            os.close(fd)
            return (f"the kernel ran the hashed descriptor by neither route (execveat: {no_execveat}; "
                    f"/proc/<pid>/fd: {no_proc}), and a run by name is no reading: that route cannot tie "
                    f"the program that ran to the digest")
    except subprocess.TimeoutExpired:
        os.close(fd)
        return f"it did not answer --supported within {BOUND} s"
    if r is None:
        os.close(fd)
        return f"it did not answer --supported within {BOUND} s"
    after = os.fstat(fd)
    again = hashlib.sha256()
    os.lseek(fd, 0, os.SEEK_SET)
    while True:
        block = os.read(fd, 1 << 20)
        if not block:
            break
        again.update(block)
    os.close(fd)
    if identity(after) != identity(before):
        # ctime, not the bytes: an edit written and put back while it ran leaves the two samples
        # equal, and only the moment of the metadata change says it happened.
        return f"the file changed while it ran: {said(identity(before))} became {said(identity(after))}"
    if again.hexdigest() != got:
        return f"the file changed while it ran: {got} became {again.hexdigest()}"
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


def stat_is_regular(mode):
    return (mode & 0o170000) == 0o100000


def selftest():
    """The probe's own rows, on a stand-in obash (a script that answers --supported) in a directory of
    its own. A script's descriptor is close-on-exec, so execveat refuses it and the rows take the
    /proc route; the CI legs take execveat. Each row has its control."""
    global run_fd, run_it, identity
    real = (run_fd, run_it, identity)

    def no_execveat(fd):
        raise OSError(38, "execveat refused for this row")

    def no_proc(program, fd):
        if program.startswith("/proc/"):
            raise OSError(13, "/proc refused for this row")
        return real[1](program, fd)

    def ctime_blind(st):
        # The sample a coarse ctime gives when an edit lands inside one tick: the same file, nothing
        # else to compare.
        return (st.st_dev, st.st_ino)

    bad = 0
    with tempfile.TemporaryDirectory() as tmp:
        prog = os.path.join(tmp, "obash")
        text = ("#!/bin/sh\n"
                "echo '[\"trap\", \"kill\", \"job-control\"]'\n"
                "if [ -n \"${REACH_SELFTEST_EDIT:-}\" ]; then printf '#' >> \"$REACH_SELFTEST_EDIT\"; fi\n"
                "exit 0\n")
        digest = hashlib.sha256(text.encode()).hexdigest()
        for name, patch, edit, want in (
                ("a descriptor route reaches the stand-in (the control)", {}, False, "reaches"),
                ("with neither descriptor route the name route gives no reading, and the line names it",
                 {"run_fd": no_execveat, "run_it": no_proc}, False,
                 "the kernel ran the hashed descriptor by neither route"),
                ("an edit the ctime sample cannot see is caught by the digest after the run",
                 {"identity": ctime_blind}, True, "the file changed while it ran: " + digest),
                ("  its control: the same blind sample and no edit reaches", {"identity": ctime_blind}, False, "reaches")):
            with open(prog, "w") as f:
                f.write(text)
            os.chmod(prog, 0o755)
            run_fd, run_it, identity = (patch.get(k, v) for k, v in zip(("run_fd", "run_it", "identity"), real))
            if edit:
                os.environ["REACH_SELFTEST_EDIT"] = prog
            try:
                got = reading(prog, digest)
            finally:
                run_fd, run_it, identity = real
                os.environ.pop("REACH_SELFTEST_EDIT", None)
            said_ = got if isinstance(got, str) else f"reaches (run by {got[3]})"
            ok = said_.startswith(want)
            print(f"{'OK      ' if ok else 'MISMATCH'} reach-probe: {name}: {said_[:300]}")
            bad += not ok
    return 1 if bad else 0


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
