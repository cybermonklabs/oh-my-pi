#!/usr/bin/env python3
"""slowpty.py <rate file> <count file> <command...>: a terminal that reads slowly, as one behind a slow link does.

Runs the command on a pty of its own and passes its output on at the number of bytes a second that the rate file holds
(0: as fast as it comes). It holds no backlog of its own: what it has not read stays with the program. The count file
gets the bytes passed on so far, and <count file>.in each piece of input with its time,
<count file>.out the same of the first output.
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

rate_file, count_file, command = sys.argv[1], sys.argv[2], sys.argv[3:]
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
total, noted, rate, read_rate = 0, 0.0, 0, 0.0
allowance, last = 0.0, time.monotonic()
try:
    while True:
        now = time.monotonic()
        if now - read_rate > 0.05:
            read_rate = now
            try:
                rate = int(open(rate_file).read().strip() or 0)
            except (OSError, ValueError):
                pass
        if now - noted > 0.1:
            noted = now
            with open(count_file + ".new", "w") as f:
                f.write(str(total))
            os.replace(count_file + ".new", count_file)
        allowance = min(allowance + (now - last) * rate, rate * 0.05 + 1) if rate else 65536
        last = now
        want = [0]
        if allowance >= 1:
            want.append(master)
        ready, _, _ = select.select(want, [], [], 0.01 if rate else 0.1)
        if 0 in ready:
            data = os.read(0, 4096)
            if data:
                with open(count_file + ".in", "a") as f:
                    f.write(f"{time.time():.4f} {data.hex()}\n")
                os.write(master, data)
        if master in ready:
            try:
                data = os.read(master, max(1, int(allowance)))
            except OSError:
                break
            if not data:
                break
            if total < 400000:
                with open(count_file + ".out", "a") as f:
                    f.write(f"{time.time():.4f} {data.hex()}\n")
            total += len(data)
            allowance -= len(data)
            while data:
                data = data[os.write(1, data):]
finally:
    termios.tcsetattr(0, termios.TCSADRAIN, saved)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 0xFF)
