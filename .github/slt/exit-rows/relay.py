#!/usr/bin/env python3
"""relay.py <dir> <command...>: a terminal between tmux and a program, one that can stop reading and read again.

Runs the command on a pty of its own and passes on what it writes. <dir>/mode holds `read` (pass on as fast as it
comes), `stop` (read nothing: what the program writes stays in the pty, and then with the program) or a number (read
at that many bytes a second). Keys from tmux are passed on in every mode. When <dir>/strip6n exists, every CSI 6n
(cursor position request) the program writes is dropped, so that the terminal never answers one. <dir>/out.bin gets
every byte passed on to the terminal; <dir>/events.log gets the epoch time of each change of mode, with the bytes
passed on so far.

Scratch branch of tester SmallLossesTester (INFRA-8609), lane exit-rows.
"""
import fcntl
import os
import pty
import select
import signal
import sys
import termios
import time
import tty

d, command = sys.argv[1], sys.argv[2:]
pid, master = pty.fork()
if pid == 0:
    os.execvp(command[0], command)


def resize(*_):
    size = fcntl.ioctl(0, termios.TIOCGWINSZ, b"\0" * 8)
    fcntl.ioctl(master, termios.TIOCSWINSZ, size)


signal.signal(signal.SIGWINCH, resize)
resize()
saved = termios.tcgetattr(0)
tty.setraw(0)
strip = os.path.exists(os.path.join(d, "strip6n"))
out = open(os.path.join(d, "out.bin"), "ab", buffering=0)
events = open(os.path.join(d, "events.log"), "a", buffering=1)
mode_file = os.path.join(d, "mode")
QUERY = b"\x1b[6n"
mode, rate, checked, total, stripped, carry = "read", 0, 0.0, 0, 0, b""
allowance, last = 0.0, time.monotonic()


def note(what):
    events.write(f"{time.time():.3f} {what} total={total} stripped={stripped}\n")


def emit(data):
    global total
    total += len(data)
    out.write(data)
    while data:
        data = data[os.write(1, data):]


note(f"start strip6n={strip}")
try:
    while True:
        now = time.monotonic()
        if now - checked > 0.005:
            checked = now
            try:
                with open(mode_file) as f:
                    m = f.read().strip() or "read"
            except OSError:
                m = "read"
            if m != (str(rate) if mode == "rate" else mode):
                if m.isdigit():
                    mode, rate, allowance = "rate", int(m), 0.0
                else:
                    mode, rate = m, 0
                note(f"mode={m}")
        if mode == "rate":
            allowance = min(allowance + (now - last) * rate, rate * 0.05 + 1)
        last = now
        want = [0]
        if mode == "read" or (mode == "rate" and allowance >= 1):
            want.append(master)
        ready, _, _ = select.select(want, [], [], 0.005)
        if 0 in ready:
            data = os.read(0, 4096)
            if data:
                os.write(master, data)
        if master in ready:
            try:
                data = os.read(master, 65536 if mode == "read" else max(1, int(allowance)))
            except OSError:
                break
            if not data:
                break
            if mode == "rate":
                allowance -= len(data)
            if strip:
                data = carry + data
                stripped += data.count(QUERY)
                data = data.replace(QUERY, b"")
                carry = b""
                for k in (3, 2, 1):
                    if data.endswith(QUERY[:k]):
                        carry, data = data[-k:], data[:-k]
                        break
            if data:
                emit(data)
finally:
    if carry:
        emit(carry)
    note("end")
    termios.tcsetattr(0, termios.TCSADRAIN, saved)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 0xFF)
