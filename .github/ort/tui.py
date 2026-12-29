#!/usr/bin/env python3
# tui.py <out.jsonl> <script> -- <argv...>: runs argv in a pseudo-terminal of 120x40, keeps its screen with pyte,
# plays the script and writes a snapshot of the screen for each "snap" step (and each "until" step) to out.jsonl.
# Script steps, joined by "|": sleep:<s>  type:<text>  enter  snap:<label>  until:<regex>:<s> (reads until the
# regex is on the screen or s seconds passed). The raw terminal output goes to out.jsonl.raw.
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

import pyte

out, script = sys.argv[1], sys.argv[2]
argv = sys.argv[sys.argv.index("--") + 1 :]
COLS, ROWS = 120, 40

pid, fd = pty.fork()
if pid == 0:
    os.environ["COLUMNS"] = str(COLS)
    os.environ["LINES"] = str(ROWS)
    os.execvp(argv[0], argv)

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
screen = pyte.Screen(COLS, ROWS)
stream = pyte.ByteStream(screen)
t0 = time.time()
raw = open(out + ".raw", "wb")
snaps = open(out, "w")
ended = False


def pump(seconds):
    global ended
    end = time.time() + seconds
    while not ended:
        left = end - time.time()
        if left <= 0:
            return
        ready, _, _ = select.select([fd], [], [], min(left, 0.05))
        if not ready:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            ended = True
            return
        if not data:
            ended = True
            return
        raw.write(data)
        stream.feed(data)


def text():
    return "\n".join(line.rstrip() for line in screen.display)


def snap(label):
    snaps.write(json.dumps({"t": round(time.time() - t0, 2), "label": label, "ended": ended, "screen": text()}) + "\n")
    snaps.flush()


for step in script.split("|"):
    kind, _, arg = step.partition(":")
    if kind == "sleep":
        pump(float(arg))
    elif kind == "type":
        for ch in arg:
            os.write(fd, ch.encode())
            pump(0.02)
    elif kind == "enter":
        os.write(fd, b"\r")
        pump(0.1)
    elif kind == "snap":
        pump(0.2)
        snap(arg)
    elif kind == "until":
        pattern, _, seconds = arg.rpartition(":")
        deadline = time.time() + float(seconds)
        while time.time() < deadline and not ended and not re.search(pattern, text()):
            pump(0.2)
        snap(f"until {pattern}: {'found' if re.search(pattern, text()) else 'NOT FOUND'}")

try:
    os.kill(pid, signal.SIGTERM)
    time.sleep(1)
    os.kill(pid, signal.SIGKILL)
except ProcessLookupError:
    pass
