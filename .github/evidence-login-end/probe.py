"""How a login chain on a terminal of its own ends, as the upstream test builds it.

echo-unread: a newline ends the last process; nobody reads the terminal.
echo-read:   the same, and the terminal is read.
closed:      no newline; the terminal is closed.
closed-full: the same, with the last process's output on the terminal, which nobody reads.
"""
import fcntl, os, pty, select, subprocess, sys, termios, time

USER = subprocess.check_output(["/usr/bin/id", "-un"], text=True).strip()


LAST = ["echo $$; read -r _", "echo unread > /dev/tty; echo $$; read -r _"]


def say(name, text):
    print(f"EVIDENCE {name}: {text}", flush=True)


def ps(pids):
    out = subprocess.run(["/bin/ps", "-o", "pid=,ppid=,uid=,stat=,wchan=,command=", "-p", ",".join(map(str, pids))],
                         capture_output=True, text=True).stdout
    return [" ".join(line.split())[:110] for line in out.splitlines()]


def drain(fd):
    got = b""
    while select.select([fd], [], [], 0.2)[0]:
        try:
            part = os.read(fd, 1024)
        except OSError:
            break
        if not part:
            break
        got += part
    return got


def ended(child, seconds):
    began = time.monotonic()
    while time.monotonic() - began < seconds:
        if child.poll() is not None:
            return f"yes, after {time.monotonic() - began:.2f} s, status {child.returncode}"
        time.sleep(0.02)
    return f"NO, not in {seconds} s"


def lead():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


def run(name):
    master, slave = pty.openpty()
    child = subprocess.Popen(
        ["/bin/sh", "-c", 'X=$$ "$@"; exit $?', "sh", "/usr/bin/login", "-pfq", USER, "/bin/sh", "-c", LAST[name == "closed-full"]],
        stdin=slave, stdout=subprocess.PIPE, preexec_fn=lead)
    os.close(slave)
    below = int(child.stdout.readline())
    login = int(subprocess.check_output(["/bin/ps", "-o", "ppid=", "-p", str(below)], text=True))
    chain = [child.pid, login, below]
    say(name, f"started: {ps(chain)}")
    if name.startswith("closed"):
        os.close(master)
    else:
        os.write(master, b"\n")
        if name == "echo-read":
            say(name, f"read from the terminal: {drain(master)!r}")
    say(name, f"the process above login ended: {ended(child, 10)}")
    say(name, f"left: {ps(chain)}")
    if child.poll() is None:
        say(name, f"now read from the terminal: {drain(master)!r}")
        say(name, f"after that it ended: {ended(child, 10)}")
        say(name, f"left: {ps(chain)}")
        if child.poll() is None:
            child.kill()
    if not name.startswith("closed"):
        os.close(master)


subprocess.run(["sw_vers"]); subprocess.run(["uname", "-m"])
for name in ["echo-unread", "closed", "closed-full"]:
    for _ in range(3):
        run(name)
