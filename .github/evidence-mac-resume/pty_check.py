#!/usr/bin/env python3
"""Start omp in a pseudo-terminal as a terminal would, resume a session, and judge whether it stays up.

The child runs `omp --resume <session>` in `--cwd`, on a pty of --rows x --cols. The parent reads everything the
child draws, answers the terminal queries a terminal answers (cursor position, device attributes, colours, sizes),
and at --seconds after the start asks the child to quit (Ctrl+C twice, then SIGTERM, then SIGKILL).

Verdict (written to --verdict as JSON, and printed):
  FAIL     the child exited before the deadline, or the output holds the compaction-cut error;
  PASS     the child was alive at the deadline, the output holds no such error, and the drawn screen holds --marker
           (text of the resumed session: the TUI drew that session);
  UNKNOWN  alive at the deadline and no error, but the marker never appeared: the check cannot say it saw the session.
"""

import argparse
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import termios
import time

ERROR = "Cannot walk a branch past the newest compaction's cut"

# Queries a TUI may send, and what a plain xterm-like terminal answers.
ANSWERS = [
    (re.compile(rb"\x1b\[\??6n"), lambda rows, cols: b"\x1b[1;1R"),
    (re.compile(rb"\x1b\[0?c"), lambda rows, cols: b"\x1b[?62;22c"),
    (re.compile(rb"\x1b\]10;\?(\x07|\x1b\\)"), lambda rows, cols: b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\"),
    (re.compile(rb"\x1b\]11;\?(\x07|\x1b\\)"), lambda rows, cols: b"\x1b]11;rgb:0000/0000/0000\x1b\\"),
    (re.compile(rb"\x1b\[14t"), lambda rows, cols: b"\x1b[4;%d;%dt" % (rows * 20, cols * 10)),
    (re.compile(rb"\x1b\[16t"), lambda rows, cols: b"\x1b[6;20;10t"),
    (re.compile(rb"\x1b\[18t"), lambda rows, cols: b"\x1b[8;%d;%dt" % (rows, cols)),
]

ANSI = re.compile(
    r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"  # OSC
    r"|\x1bP[^\x1b]*\x1b\\"  # DCS
    r"|\x1b\[[0-?]*[ -/]*[@-~]"  # CSI
    r"|\x1b[@-Z\\-_]"  # other two-byte escapes
    r"|[\x00-\x08\x0b-\x1f\x7f]"
)


def strip(data: bytes) -> str:
    return ANSI.sub("", data.decode("utf-8", "replace").replace("\r\n", "\n").replace("\r", "\n"))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--omp", required=True)
    parser.add_argument("--session", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--marker", required=True)
    parser.add_argument("--seconds", type=float, default=30.0)
    parser.add_argument("--rows", type=int, default=45)
    parser.add_argument("--cols", type=int, default=140)
    parser.add_argument("--out", required=True, help="directory for transcript.raw, transcript.txt and verdict.json")
    args = parser.parse_args()
    os.makedirs(args.out, exist_ok=True)

    argv = [args.omp, "--resume", args.session]
    started = time.monotonic()
    pid, fd = pty.fork()
    if pid == 0:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", args.rows, args.cols, 0, 0))
        os.chdir(args.cwd)
        os.execv(args.omp, argv)

    raw = bytearray()
    scanned = 0
    answered = 0
    status = None
    exited_at = None

    def pump(until: float) -> None:
        nonlocal scanned, answered, status, exited_at
        while time.monotonic() < until and status is None:
            ready, _, _ = select.select([fd], [], [], 0.2)
            if ready:
                try:
                    chunk = os.read(fd, 65536)
                except OSError:
                    chunk = b""
                if chunk:
                    raw.extend(chunk)
                    start = max(0, scanned - 32)
                    window = bytes(raw[start:])
                    for pattern, answer in ANSWERS:
                        for match in pattern.finditer(window):
                            if start + match.end() > scanned:
                                os.write(fd, answer(args.rows, args.cols))
                                answered += 1
                    scanned = len(raw)
            done, code = os.waitpid(pid, os.WNOHANG)
            if done:
                status = code
                exited_at = time.monotonic() - started

    deadline = started + args.seconds
    pump(deadline)
    alive_at_deadline = status is None
    quit_steps = []
    if alive_at_deadline:
        for key in (b"\x03", b"\x03"):
            try:
                os.write(fd, key)
                quit_steps.append("ctrl-c")
            except OSError:
                break
            pump(time.monotonic() + 1.5)
            if status is not None:
                break
        pump(time.monotonic() + 8)
        if status is None:
            os.kill(pid, signal.SIGTERM)
            quit_steps.append("SIGTERM")
            pump(time.monotonic() + 5)
        if status is None:
            os.kill(pid, signal.SIGKILL)
            quit_steps.append("SIGKILL")
            pump(time.monotonic() + 5)
    # Drain what is left in the pty.
    while True:
        ready, _, _ = select.select([fd], [], [], 0.2)
        if not ready:
            break
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        raw.extend(chunk)

    text = strip(bytes(raw))
    with open(os.path.join(args.out, "transcript.raw"), "wb") as f:
        f.write(raw)
    with open(os.path.join(args.out, "transcript.txt"), "w", encoding="utf-8") as f:
        f.write(text)

    exit_code = None
    signalled = None
    if status is not None:
        if os.WIFEXITED(status):
            exit_code = os.WEXITSTATUS(status)
        elif os.WIFSIGNALED(status):
            signalled = os.WTERMSIG(status)
    error_seen = ERROR in text or ERROR.encode() in raw
    marker_seen = args.marker in text
    if not alive_at_deadline or error_seen:
        verdict = "FAIL"
    elif marker_seen:
        verdict = "PASS"
    else:
        verdict = "UNKNOWN"
    lines = [line.strip() for line in text.split("\n") if line.strip()]
    key_lines = [line for line in lines if ERROR in line or "rror" in line or args.marker in line][:20]
    result = {
        "verdict": verdict,
        "argv": argv[1:],
        "cwd": args.cwd,
        "seconds": args.seconds,
        "alive_at_deadline": alive_at_deadline,
        "exited_after_seconds": None if exited_at is None else round(exited_at, 2),
        "exit_code": exit_code,
        "signal": signalled,
        "quit_steps": quit_steps,
        "error_seen": error_seen,
        "marker": args.marker,
        "marker_seen": marker_seen,
        "terminal_answers": answered,
        "output_bytes": len(raw),
        "key_lines": key_lines,
        "last_lines": lines[-25:],
    }
    with open(os.path.join(args.out, "verdict.json"), "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
