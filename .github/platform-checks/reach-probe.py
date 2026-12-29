"""The REACH probe: does WHO, as root of a user namespace of its own, run the obash this job built?

usage: python3 reach-probe.py <path to obash> <the sha256 the job recorded for it>
Writes one line: "reaches <path>: ..." or "does not reach <path>: <why>".

It reads nothing by name twice: the file is opened once, without following a link (O_NOFOLLOW) and
without waiting for a writer (O_NONBLOCK), fstat must call it a regular file, the bytes of that one
descriptor are hashed, and the program run is that same descriptor (/proc/self/fd/N), so the digest
reported is the digest of what ran. A version line proved too little (any bash prints one), and a
text match on the feature list proved too little as well: partial or malformed output holding the
marker passed, and so did another program printing the list. So the output must decode whole, as
JSON, into obash's shape (a list of feature names holding "job-control"), and the digest must be
the one the job recorded for the binary it built.

This file is the same text in .github/platform-checks (the platform-checks leg) and
.github/sami-checks (the gVisor rows); the two must not drift.
"""
import hashlib
import json
import os
import subprocess
import sys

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
    if want and got != want:
        return f"it is not the obash this job built: it holds sha256 {got}, the build wrote {want}"
    # The program run is the descriptor that was hashed, /proc/<pid>/fd/N of this process, which
    # needs the descriptor open past the fork (pass_fds), so no second open by name can put another
    # file in between. gVisor refuses that path for a user mapped into the namespace (uid 1000's
    # gVisor leg reads EACCES on /proc/<pid>/fd/N, run 52586523264), so the probe then runs the
    # path itself and reads the descriptor again afterwards: the bytes it hashed are still the
    # bytes of that inode, and the line says which of the two routes ran.
    by = "descriptor"
    try:
        r = run_it(f"/proc/{os.getpid()}/fd/{fd}", fd)
    except OSError:
        by = "name"
        try:
            r = run_it(path, fd)
        except OSError as e:
            os.close(fd)
            return f"the kernel refused it: {e}"
    except subprocess.TimeoutExpired:
        os.close(fd)
        return f"it did not answer --supported within {BOUND} s"
    if r is None:
        os.close(fd)
        return f"it did not answer --supported within {BOUND} s"
    again = hashlib.sha256()
    os.lseek(fd, 0, os.SEEK_SET)
    while True:
        block = os.read(fd, 1 << 20)
        if not block:
            break
        again.update(block)
    os.close(fd)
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


def main(argv):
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
