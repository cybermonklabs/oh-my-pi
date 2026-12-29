#!/usr/bin/env python3
"""B4 (scratch branch infra-8609/two-ports-tester, INFRA-8609): `zcurses input` with a reader that goes away and
comes back, through obash itself (run as `zsh -f`, built from the tree's crates/shell or crates/pi-shell).

stdin is a pty (the terminal curses sets its modes on, 600 x 400 cells); stdout is a FIFO. The screen curses writes
before it waits for a key is about 240 KiB, so obash's writer thread takes it in parts of 64 KiB. Reader R2 opens
the FIFO and reads nothing: part 1 fills the pipe, part 2 waits in the kernel. R2 closes (part 2 fails with EPIPE;
obash runs with SIGPIPE ignored, as under `trap '' PIPE`), and reader R3 opens the FIFO. Whatever R3 gets past
the 64 KiB the pipe kept is screen text that came after the failed part: the end of a screen without its middle.

On Linux obash writes a FIFO through a writer thread only when it cannot open the FIFO again through
/proc/self/fd (otherwise through a private non-blocking description, which reports the error at once). The probe
takes the write permission off the FIFO after obash's descriptor is open (as for a FIFO of another user), so
obash's reopen fails with EACCES; the thread `obash-write` shows which route ran.

How R3 comes back between the failed part and the next one (the window is short):
  trap    a USR1 trap (sleep 2) runs while `input` waits; R2 closes and R3 opens during the trap
  strace  each write to the FIFO returns 0.4 s late (strace -P FIFO inject delay_exit), the failed one too
  race    R2 closes and R3 opens at once, ten times, no help
Controls: whole (one reader reads all), private (no chmod: the private description route), term (stdout on the
pty). Each run compares the pty's termios before obash and after it ends.
"""
import fcntl
import json
import os
import select
import shutil
import signal
import stat
import struct
import subprocess
import termios
import threading
import time
from pathlib import Path

RES = Path(os.environ["TP_RES"])
VARIANT = os.environ["TP_VARIANT"]
OBASH = Path(os.environ["TP_OBASH"])
HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "curses.zsh"
BASE = Path(os.environ.get("TP_BASE", "/srv/tp")) / f"b4-{int(time.time())}"
ROWS, COLS = 600, 400
PART = 64 << 10
(RES / "logs").mkdir(parents=True, exist_ok=True)
BASE.mkdir(parents=True, exist_ok=True)
OUT = RES / f"b4-{VARIANT}.json"
results = []


def say(*a):
    print(*a, flush=True)


def add(case, **k):
    row = {"variant": VARIANT, "case": case, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **k}
    results.append(row)
    say("ROW", json.dumps(row)[:3000])
    OUT.write_text(json.dumps(results, indent=1))


# The rows: a marker, then letters no two neighbours of which repeat, so no terminal shortcut shortens them.
ROWS_FILE = BASE / "rows.txt"
_seed = 12345
_lines = []
for r in range(ROWS):
    chars = []
    for _ in range(COLS - 1 - 6):
        _seed = (_seed * 1103515245 + 12345) & 0x7FFFFFFF
        chars.append("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[(_seed >> 8) % 62])
    _lines.append(f"R{r:04d}:" + "".join(chars))
ROWS_FILE.write_text("\n".join(_lines) + "\n")
MARKERS = [f"R{r:04d}:".encode() for r in range(ROWS)]

ZSH = BASE / "bin" / "zsh"
ZSH.parent.mkdir()
ZSH.symlink_to(OBASH)
STRACE = shutil.which("strace")
OBASH_OPTS = ["--no-extras"]


def markers_in(data):
    return [r for r, m in enumerate(MARKERS) if m in data]


def open_pty():
    master, slave = os.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    return master, slave


def attrs(fd):
    try:
        a = termios.tcgetattr(fd)
        return {"iflag": a[0], "oflag": a[1], "cflag": a[2], "lflag": a[3], "cc": [c if isinstance(c, int) else c[0] for c in a[6]]}
    except termios.error as e:
        return {"error": str(e)}


def fionread(fd):
    buf = fcntl.ioctl(fd, termios.FIONREAD, b"\0\0\0\0")
    return struct.unpack("i", buf)[0]


def children(pid):
    try:
        return [int(x) for x in Path(f"/proc/{pid}/task/{pid}/children").read_text().split()]
    except OSError:
        return []


def threads(pid):
    out = []
    try:
        for t in Path(f"/proc/{pid}/task").iterdir():
            try:
                comm = (t / "comm").read_text().strip()
                wchan = (t / "wchan").read_text().strip() if comm == "obash-write" else ""
                out.append((comm, wchan))
            except OSError:
                pass
    except OSError:
        pass
    return out


def sig_ignored(pid, signum):
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("SigIgn:"):
                return bool(int(line.split()[1], 16) & (1 << (signum - 1)))
    except OSError:
        return None
    return None


class Reader:
    """Reads a descriptor (FIFO reader or pty master) in a thread until end of file or close."""

    def __init__(self, fd, label):
        self.fd, self.label, self.data, self.stop, self.eof = fd, label, bytearray(), False, False
        self.t = threading.Thread(target=self.run, daemon=True)
        self.t.start()

    def run(self):
        while not self.stop:
            r, _, _ = select.select([self.fd], [], [], 0.05)
            if not r:
                continue
            try:
                chunk = os.read(self.fd, 1 << 16)
            except BlockingIOError:
                continue
            except OSError:
                self.eof = True
                return
            if not chunk:
                self.eof = True
                return
            self.data += chunk

    def join(self, timeout):
        self.t.join(timeout)
        self.stop = True
        self.t.join(1)


def spawn(fifo_w, slave, env, err, use_strace=None):
    argv = [str(ZSH), *OBASH_OPTS, "-f", str(SCRIPT)]
    if use_strace:
        argv = [STRACE, "-f", "-qq", "-o", str(err.with_suffix(".strace")), "-P", str(use_strace), "-e", "trace=write",
                "-e", "inject=write:delay_exit=400000", *argv]
    p = subprocess.Popen(argv, stdin=slave, stdout=fifo_w, stderr=err.open("w"), env=env, cwd=BASE,
                         start_new_session=True, restore_signals=False, close_fds=True)
    return p


def shell_pid(p, use_strace):
    if not use_strace:
        return p.pid
    end = time.time() + 10
    while time.time() < end:
        kids = children(p.pid)
        if kids:
            return kids[0]
        time.sleep(0.01)
    return None


def wait_mark(mark, word, timeout):
    end = time.time() + timeout
    while time.time() < end:
        if mark.exists() and word in mark.read_text():
            return True
        time.sleep(0.01)
    return False


def run_fifo(case, how, blocking_route=True, reader_reads=False):
    """One obash run with stdout on a FIFO. `how`: whole, trap, strace, race."""
    d = BASE / case
    d.mkdir()
    fifo, mark, err = d / "fifo", d / "mark", RES / "logs" / f"b4-{case}-{VARIANT}.err"
    os.mkfifo(fifo, 0o600)
    master, slave = open_pty()
    before = attrs(slave)
    r2 = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
    w = os.open(fifo, os.O_WRONLY)
    if blocking_route:
        os.chmod(fifo, 0o400)
    env = {"HOME": str(d), "PATH": "/usr/bin:/bin", "TERM": "xterm-256color", "LANG": "C.UTF-8", "TP_ROWS": str(ROWS_FILE),
           "TP_MARK": str(mark), "TP_TRAP_SLEEP": "2"}
    use_strace = fifo if how == "strace" else None
    p = spawn(w, slave, env, err, use_strace)
    os.close(w)
    pid = shell_pid(p, use_strace)
    row = {"how": how, "blocking_route": blocking_route, "pid_found": pid is not None}
    pty_reader = Reader(master, "pty")
    r2_reader = Reader(r2, "r2") if reader_reads else None
    r3_reader = None
    # Wait until the screen is out as far as it goes: the pipe full (64 KiB in R2's pipe) and, on the thread route,
    # the writer thread waiting in the kernel; or, with a reading reader, the whole screen read.
    blocked, during, thr, full_since = False, None, [], None
    end = time.time() + 60
    while time.time() < end and p.poll() is None:
        if mark.exists() and "drawn" in mark.read_text():
            during = during or attrs(slave)
            thr = threads(pid) if pid else []
            if reader_reads:
                if len(r2_reader.data) > 0 and markers_in(bytes(r2_reader.data[-PART * 2:]))[-1:] == [ROWS - 1]:
                    blocked = True
                    break
            else:
                waiting = [wc for comm, wc in thr if comm == "obash-write"]
                full = fionread(r2) >= PART
                full_since = (full_since or time.time()) if full else None
                held = full_since is not None and time.time() - full_since >= 1.0
                if full and (not blocking_route or any("pipe" in wc for wc in waiting) or (waiting and held)):
                    time.sleep(0.3)
                    thr = threads(pid) if pid else []
                    blocked = fionread(r2) >= PART
                    break
        time.sleep(0.02)
    row.update(screen_waiting=blocked, pipe_bytes=None if reader_reads else fionread(r2), threads=thr,
               writer_thread=any(c == "obash-write" for c, _ in thr), sigpipe_ignored=sig_ignored(pid, 13) if pid else None,
               termios_changed_during=during is not None and during != before)
    t = {}
    if how in ("trap", "strace", "race") and blocked:
        if how == "trap":
            os.kill(pid, signal.SIGUSR1)
            row["trap_started"] = wait_mark(mark, "start", 5)
            t["close"] = time.time()
            os.close(r2)
            time.sleep(0.3)
            r3 = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
            t["open"] = time.time()
            r3_reader = Reader(r3, "r3")
            row["trap_ended"] = wait_mark(mark, "end", 10)
            time.sleep(1.5)
        elif how == "strace":
            t["close"] = time.time()
            os.close(r2)
            time.sleep(0.1)
            r3 = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
            t["open"] = time.time()
            r3_reader = Reader(r3, "r3")
            time.sleep(3)
        else:
            t["close"] = time.time()
            os.close(r2)
            r3 = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
            t["open"] = time.time()
            r3_reader = Reader(r3, "r3")
            time.sleep(1.5)
        row["close_to_open_us"] = round((t["open"] - t["close"]) * 1e6)
    elif how != "whole":
        os.close(r2)
        row["error"] = "the screen did not wait as expected"
    if how == "whole":
        time.sleep(0.5)
    # The key, then the end.
    try:
        os.write(master, b"q")
    except OSError as e:
        row["key_error"] = str(e)
    try:
        code = p.wait(20)
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        code = "TIMEOUT"
        p.wait()
    after = attrs(slave)
    reader = r2_reader if how == "whole" else r3_reader
    if reader:
        reader.join(10)
    pty_reader.join(2)
    os.close(slave)
    data = bytes(reader.data) if reader else b""
    row.update(exit=code, termios_same=after == before, termios_before=before, termios_after=after,
               marks=mark.read_text().splitlines() if mark.exists() else [], read_bytes=len(data),
               reader_eof=reader.eof if reader else None, stderr=err.read_text(errors="replace")[-600:])
    (RES / "logs" / f"b4-{case}-{VARIANT}.bin").write_bytes(data)
    return row, data

def analyse(row, data, whole):
    """R3's bytes against the whole screen: the 64 KiB the pipe kept, then what came after it. The fault is screen
    text in the tail with rows before it that no reader got (a part that failed, and parts after it written)."""
    kept, tail = data[:PART], data[PART:]
    row["kept_is_screen_start"] = bool(whole) and kept == whole[:PART]
    part_rows = {}
    if whole:
        for k in range(0, (len(whole) + PART - 1) // PART):
            part_rows[k + 1] = markers_in(whole[k * PART:(k + 1) * PART])
    tail_rows = markers_in(tail)
    seen = markers_in(data)
    missing = [r for r in range(max(seen) + 1) if r not in seen] if seen else []
    row["tail_bytes"] = len(tail)
    row["tail_rows"] = len(tail_rows)
    row["tail_rows_first_last"] = [tail_rows[0], tail_rows[-1]] if tail_rows else []
    row["rows_missing_before_last_seen"] = len(missing)
    row["missing_first_last"] = [missing[0], missing[-1]] if missing else []
    row["part_rows_first_last"] = {k: [v[0], v[-1]] if v else [] for k, v in part_rows.items()}
    row["end_without_middle"] = len(tail_rows) > 0 and len(missing) > 0
    return row



def main():
    say("B4 obash", OBASH, "strace", STRACE)
    # The line's obash takes `--no-extras` (every command bash does not build in comes from PATH); the published
    # pi-shell obash has no such option and reads it as the zsh option `no_extras`. Use it only where it is known.
    probe = subprocess.run([str(ZSH), "--no-extras", "-f", "-c", "exit 0"], capture_output=True, timeout=30,
                           env={"PATH": "/usr/bin:/bin", "HOME": str(BASE)}, cwd=BASE)
    if probe.returncode != 0:
        OBASH_OPTS.clear()
    add("options", no_extras_supported=probe.returncode == 0, obash_opts=list(OBASH_OPTS),
        probe_stderr=probe.stderr.decode(errors="replace")[-300:])
    row, whole = run_fifo("whole", "whole", blocking_route=True, reader_reads=True)
    rows_seen = markers_in(whole)
    row.update(screen_bytes=len(whole), rows_seen=len(rows_seen), parts=(len(whole) + PART - 1) // PART)
    add("whole", **row)
    for case, how, route in (("trap", "trap", True), ("strace", "strace", True), ("private", "trap", False)):
        if how == "strace" and not STRACE:
            add(case, error="no strace")
            continue
        r, data = run_fifo(case, how, blocking_route=route)
        add(case, **analyse(r, data, whole))
    hits = 0
    for n in range(10):
        r, data = run_fifo(f"race{n}", "race", blocking_route=True)
        r = analyse(r, data, whole)
        hits += bool(r.get("end_without_middle"))
        add(f"race{n}", **r)
    # The terminal itself as stdout: the whole screen arrives and the modes come back.
    master, slave = open_pty()
    before = attrs(slave)
    d = BASE / "term"
    d.mkdir()
    mark, err = d / "mark", RES / "logs" / f"b4-term-{VARIANT}.err"
    env = {"HOME": str(d), "PATH": "/usr/bin:/bin", "TERM": "xterm-256color", "LANG": "C.UTF-8", "TP_ROWS": str(ROWS_FILE),
           "TP_MARK": str(mark), "TP_TRAP_SLEEP": "2"}
    p = subprocess.Popen([str(ZSH), *OBASH_OPTS, "-f", str(SCRIPT)], stdin=slave, stdout=slave, stderr=err.open("w"),
                         env=env, cwd=BASE, start_new_session=True, restore_signals=False, close_fds=True)
    rd = Reader(master, "pty")
    end = time.time() + 60
    while time.time() < end and not (markers_in(bytes(rd.data[-PART:]))[-1:] == [ROWS - 1]):
        time.sleep(0.05)
    during = attrs(slave)
    time.sleep(0.5)
    os.write(master, b"q")
    try:
        code = p.wait(20)
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        code = "TIMEOUT"
    after = attrs(slave)
    rd.join(2)
    data = bytes(rd.data)
    add("term", exit=code, read_bytes=len(data), rows_seen=len(markers_in(data)), termios_same=after == before,
        termios_changed_during=during != before, marks=mark.read_text().splitlines() if mark.exists() else [],
        stderr=err.read_text(errors="replace")[-600:])
    add("summary", race_hits=hits, race_tries=10,
        trap=next(({k: r.get(k) for k in ("writer_thread", "trap_started", "trap_ended", "tail_rows", "end_without_middle",
                                          "kept_is_screen_start", "termios_same")} for r in results if r["case"] == "trap"), None),
        strace=next(({k: r.get(k) for k in ("writer_thread", "tail_rows", "end_without_middle", "termios_same")}
                     for r in results if r["case"] == "strace"), None))


if __name__ == "__main__":
    main()
