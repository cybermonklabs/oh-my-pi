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


def reading(path, want):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as e:
        return f"the kernel refused it: {e}"
    with open(fd, "rb", closefd=False) as fh:
        st = os.fstat(fd)
        if not stat_is_regular(st.st_mode):
            return f"it is no regular file (mode {oct(st.st_mode)})"
        digest = hashlib.sha256()
        while True:
            block = fh.read(1 << 20)
            if not block:
                break
            digest.update(block)
    got = digest.hexdigest()
    if want and got != want:
        return f"it is not the obash this job built: it holds sha256 {got}, the build wrote {want}"
    try:
        # The child is the descriptor that was hashed: /proc/self/fd/N of its own process, which
        # needs that descriptor open past the fork (pass_fds), so no second open by name can slip
        # another file in between.
        r = subprocess.run([f"/proc/{os.getpid()}/fd/{fd}", "--supported"], capture_output=True, text=True,
                           timeout=BOUND, pass_fds=(fd,))
    except subprocess.TimeoutExpired:
        return f"it did not answer --supported within {BOUND} s"
    except OSError as e:
        return f"the kernel refused it: {e}"
    finally:
        os.close(fd)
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
    return None, got, features


def stat_is_regular(mode):
    return (mode & 0o170000) == 0o100000


def main(argv):
    path = argv[0]
    want = argv[1] if len(argv) > 1 else ""
    got = reading(path, want)
    if isinstance(got, str):
        print(f"does not reach {path}: {got}")
        return 0
    _, digest, features = got
    print(f"reaches {path}: sha256 {digest}, {len(features)} features: {json.dumps(features)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
