"""What a user of a Mac can read of, and send to, each process above one of theirs.

    probe.py run        starts the chains below and prints what each one wrote
    probe.py walk NAME FILE   walks from this process to pid 1 and appends to FILE
"""
import ctypes
import errno
import os
import pty
import pwd
import subprocess
import sys
import tempfile

PROC_PIDTBSDINFO = 3
BSDINFO_SIZE = 136


def bsdinfo(pid):
    """proc_pidinfo's own result and errno; arg 1 as omp's reader passes it."""
    libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    buffer = ctypes.create_string_buffer(BSDINFO_SIZE)
    ctypes.set_errno(0)
    got = libproc.proc_pidinfo(pid, PROC_PIDTBSDINFO, ctypes.c_uint64(1), buffer, BSDINFO_SIZE)
    return got, ctypes.get_errno()


def signal_zero(pid):
    try:
        os.kill(pid, 0)
        return 0, 0
    except OSError as error:
        return -1, error.errno


def name(code):
    return errno.errorcode.get(code, "0")


def walk(chain, path):
    with open(path, "a") as out:
        pid = os.getpid()
        while pid > 0:
            row = subprocess.run(
                ["/bin/ps", "-o", "ppid=,uid=,ruid=,svuid=,comm=", "-p", str(pid)],
                capture_output=True, text=True).stdout.split(None, 4)
            if len(row) < 5:
                out.write(f"EVIDENCE {chain}: ps has no process {pid}\n")
                break
            ppid, uid, ruid, svuid, command = row
            got, read_error = bsdinfo(pid)
            sent, kill_error = signal_zero(pid)
            if got == BSDINFO_SIZE:
                means = "read"
            elif sent == 0:
                means = "NOT READ BUT MAY BE SIGNALLED: the old guard refuses every kill"
            else:
                means = "neither: the old walk ends here"
            out.write(
                f"EVIDENCE {chain}: {command.strip()} pid={pid} ppid={ppid} uid={uid} ruid={ruid} svuid={svuid}"
                f" | proc_pidinfo={got} {name(read_error) if got <= 0 else ''}"
                f" | kill(pid,0)={sent} {name(kill_error)} | {means}\n")
            pid = int(ppid)


def in_terminal(argv):
    """Runs argv with a terminal of its own, as a terminal window does."""
    pid, fd = pty.fork()
    if pid == 0:
        os.execv(argv[0], argv)
    shown = b""
    while True:
        try:
            data = os.read(fd, 4096)
        except OSError:
            break
        if not data:
            break
        shown += data
    _, status = os.waitpid(pid, 0)
    print(f"exit={os.waitstatus_to_exitcode(status)} shown={shown[-600:]!r}", flush=True)


def run():
    user = pwd.getpwuid(os.getuid()).pw_name
    print(f"EVIDENCE user={user} uid={os.getuid()} euid={os.geteuid()}", flush=True)
    subprocess.run(["/bin/ls", "-l", "/usr/bin/login", "/usr/bin/sudo"], check=False)
    me = [sys.executable, os.path.abspath(__file__), "walk"]
    folder = tempfile.mkdtemp()
    os.chmod(folder, 0o755)

    def file(chain):
        return os.path.join(folder, chain)

    print("== login, started by the user in a terminal", flush=True)
    in_terminal(["/usr/bin/login", "-pfq", user, *me, "login", file("login")])
    print("== login, started by root in a terminal", flush=True)
    in_terminal(["/usr/bin/sudo", "-n", "/usr/bin/login", "-pfq", user, *me, "root-login", file("root-login")])
    print("== sudo", flush=True)
    done = subprocess.run(["/usr/bin/sudo", "-n", "-u", f"#{os.getuid()}", *me, "sudo", file("sudo")], check=False)
    print(f"exit={done.returncode}", flush=True)
    missing = 0
    for chain in ("login", "root-login", "sudo"):
        try:
            with open(file(chain)) as lines:
                print(lines.read(), end="", flush=True)
        except OSError as error:
            missing += 1
            print(f"EVIDENCE {chain}: the chain wrote nothing: {error}", flush=True)
    return missing


if sys.argv[1:2] == ["walk"]:
    walk(sys.argv[2], sys.argv[3])
else:
    sys.exit(run())
