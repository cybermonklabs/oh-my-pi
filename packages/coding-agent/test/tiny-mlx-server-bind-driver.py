"""Runs `Server._bind` of src/tiny/mlx-server.py for tiny-mlx-server-bind.test.ts.

Usage: python3 -I -B tiny-mlx-server-bind-driver.py <mlx-server.py> <row> <args...>

  identity <dir>
      A binder that waits on the lock file must not bind while the path names a file another
      holder made and locked after the first holder removed its own, and must not remove that file.
  bind <socket> <seconds>
      One `_bind` of <socket> in a child process with <seconds> of wall time.
  bind-mismatch <socket> <seconds>
      The same, with each `os.lstat` of the lock path in the child reporting another inode, so the
      lock file never matches the file the child locked.
  relocation <dir>
      `_bind` of a socket in the relocation directory, with `relocation_dir` pointed at a symbolic
      link to a directory, at a file, and at a directory open to others, each in <dir>.

Each row prints one JSON object on stdout, which the test reads; a child's own output reaches the
test only inside that object.
"""

import errno
import fcntl
import importlib.util
import json
import os
import resource
import signal
import subprocess
import sys
import threading
import time
import types

# Loading mlx-server.py must not write a bytecode cache beside it in the source tree.
sys.dont_write_bytecode = True

# The seconds after which a child of the `bind` rows ends itself, whatever the parent does, so a
# binder that loops is never left running.
CHILD_ALARM_S = 60


def load(module_path):
    spec = importlib.util.spec_from_file_location("mlx_server", module_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def bind(module, socket_path):
    """One bind as the worker does it; the listening socket is closed at once."""
    module.Server(None, "bind-test", 60)._bind(socket_path).close()


def wait_until(predicate, seconds):
    deadline = time.monotonic() + seconds
    while not predicate():
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.005)
    return True


def row_identity(module_path, directory):
    module = load(module_path)
    socket_path = os.path.join(directory, "s")
    lock_path = f"{socket_path}.bind.lock"

    # The inode of each file the binder asks to lock, so the row knows which file it waits on.
    # A stand-in for the fcntl module inside mlx-server.py records it; /proc, which would show it
    # too, does not exist on macOS.
    asked = []
    real_flock = fcntl.flock

    def flock(fd, operation):
        if operation == fcntl.LOCK_EX:
            asked.append(os.fstat(fd).st_ino)
        real_flock(fd, operation)

    module.fcntl = types.SimpleNamespace(flock=flock, LOCK_EX=fcntl.LOCK_EX, LOCK_UN=fcntl.LOCK_UN)

    first = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    real_flock(first, fcntl.LOCK_EX)
    first_ino = os.fstat(first).st_ino
    outcome = {}

    def run():
        try:
            bind(module, socket_path)
            outcome["bound"] = True
        except Exception as error:  # noqa: BLE001 - the row reports any failure
            outcome["raised"] = repr(error)

    binder = threading.Thread(target=run, daemon=True)
    binder.start()
    # The binder holds a descriptor of the first file once it asks to lock it, whether or not it
    # is blocked in flock yet, so the row goes on at once.
    report = {"firstLockAsked": wait_until(lambda: first_ino in asked or bool(outcome), 5) and first_ino in asked}

    # The first holder ends as the protocol says: it removes the file while it holds the lock.
    # A second holder makes and locks a new file at the same path before the first lets go.
    os.unlink(lock_path)
    second = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
    real_flock(second, fcntl.LOCK_EX)
    second_ino = os.fstat(second).st_ino
    os.close(first)

    # The binder now gets the first file's lock. It must ask for the second file's lock, which
    # blocks while this process holds it, so the report can be read as soon as it asks; a binder
    # that binds instead fails the row.
    report["secondLockAsked"] = wait_until(lambda: second_ino in asked or bool(outcome), 5) and second_ino in asked
    report["whileSecondHeld"] = dict(outcome)
    try:
        report["secondStillNamed"] = os.lstat(lock_path).st_ino == second_ino
    except FileNotFoundError:
        report["secondStillNamed"] = False

    # The second holder ends as the protocol says; the binder then binds on a file of its own. A
    # binder that removed the second holder's file already left nothing here to remove.
    if report["secondStillNamed"]:
        os.unlink(lock_path)
    os.close(second)
    binder.join(10)
    report["after"] = dict(outcome)
    report["lockLeft"] = os.path.lexists(lock_path)
    return report


def row_bind(module_path, socket_path, seconds, mismatch):
    """`_bind` in a child process, with its wall time bound and its CPU time measured."""
    command = [sys.executable, "-I", "-B", os.path.abspath(__file__), module_path, "child", socket_path]
    command.append("mismatch" if mismatch else "plain")
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    started = time.monotonic()
    child = subprocess.Popen(
        command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    try:
        out, err = child.communicate(timeout=seconds)
        settled = True
    except subprocess.TimeoutExpired:
        child.kill()
        out, err = child.communicate()
        settled = False
    wall = time.monotonic() - started
    # The child is reaped, so the children's usage now holds its CPU time.
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = (after.ru_utime - before.ru_utime) + (after.ru_stime - before.ru_stime)
    report = {
        "settled": settled,
        "wallSeconds": round(wall, 3),
        "cpuSeconds": round(cpu, 3),
        "exitCode": child.returncode,
        "stderr": err[-2000:],
    }
    lines = out.strip().splitlines()
    try:
        report["result"] = json.loads(lines[-1]) if lines else None
    except ValueError:
        report["result"] = None
        report["stdout"] = out[-2000:]
    return report


def row_relocation(module_path, directory):
    """`_bind` in the relocation directory runs the native listener's check of it: a symbolic link or a
    file there fails the bind with EACCES and nothing is made through it; a directory open to others is
    made private."""
    module = load(module_path)
    target = os.path.join(directory, "target")
    os.mkdir(target, 0o700)
    link = os.path.join(directory, "link")
    os.symlink(target, link)
    plain = os.path.join(directory, "file")
    with open(plain, "w"):
        pass
    wide = os.path.join(directory, "wide")
    os.mkdir(wide)
    os.chmod(wide, 0o755)
    report = {}
    for name, relocated in (("link", link), ("file", plain), ("wide", wide)):
        module.relocation_dir = lambda relocated=relocated: relocated
        try:
            bind(module, os.path.join(relocated, "s.sock"))
            report[name] = {"outcome": "bound"}
        except OSError as error:
            report[name] = {
                "outcome": "raised",
                "type": type(error).__name__,
                "errno": errno.errorcode.get(error.errno),
                "message": error.strerror,
            }
    report["madeThroughLink"] = sorted(os.listdir(target))
    report["wideMode"] = oct(os.stat(wide).st_mode & 0o777)
    return report


def child(module_path, socket_path, mode):
    signal.alarm(CHILD_ALARM_S)
    lock_path = f"{socket_path}.bind.lock"
    checks = [0]
    if mode == "mismatch":
        real_lstat = os.lstat

        def lstat(path, *args, **kwargs):
            st = real_lstat(path, *args, **kwargs)
            if os.fspath(path) != lock_path:
                return st
            checks[0] += 1
            fields = list(st[:10])
            fields[1] += 1  # st_ino: another file than the one the binder holds
            return os.stat_result(fields)

        # mlx-server.py reads `os.lstat` from the os module at each call.
        os.lstat = lstat
    module = load(module_path)
    try:
        bind(module, socket_path)
        result = {"outcome": "listening"}
    except Exception as error:  # noqa: BLE001 - the row reports any failure
        result = {"outcome": "raised", "type": type(error).__name__, "message": str(error)}
    result["lockChecks"] = checks[0]
    print(json.dumps(result), flush=True)


def main():
    module_path, row, args = os.path.abspath(sys.argv[1]), sys.argv[2], sys.argv[3:]
    if row == "child":
        child(module_path, args[0], args[1])
        return
    if row == "identity":
        report = row_identity(module_path, args[0])
    elif row in ("bind", "bind-mismatch"):
        report = row_bind(module_path, args[0], float(args[1]), row == "bind-mismatch")
    elif row == "relocation":
        report = row_relocation(module_path, args[0])
    else:
        raise SystemExit(f"unknown row {row!r}")
    print(json.dumps(report), flush=True)


if __name__ == "__main__":
    main()
