#!/usr/bin/env python3
"""Runs one libtest binary in one process, as its caller asked, under the tree's bound per test.

    libtest-bound.py --nextest-config PATH --package NAME -- BINARY [LIBTEST ARGUMENTS...]

The tree's .config/nextest.toml holds the one time bound per test: its default profile's
slow-timeout (period times terminate-after) and the overrides that name one test. nextest applies
it to a test in a process of its own. A binary run whole, in one libtest process, has no bound
per test, so one test that never ends holds the run until the caller's bound for the whole binary,
and the run then names nothing. This runner gives that run the tree's bound and names the tests.

The command runs as it is, and its output passes through unchanged, so a run in which libtest keeps
reporting is the same run, byte for byte. The arguments must ask for libtest's JSON events
(-Z unstable-options --format json); the runner reads them as they come, and adds --logfile (a file
of its own, which no child of the binary can write to) to read each result. libtest's nightly
answers that option with "warning: `--logfile` is deprecated" before anything else; the runner
drops that warning, which its own option caused (a --logfile the caller gives keeps its warning).
When libtest has started tests it has not reported, and has reported nothing for the longest bound
among them, the binary has stopped making progress: every test it is running has run past its bound,
or libtest itself is stuck. The runner then decides to stop the binary, and takes a cutoff: it reads
exactly the bytes the pipe holds at that moment (FIONREAD), as it reads all output, then libtest's
--logfile to its end. There a line counts only as `ok NAME`, `failed NAME`, `ignored NAME` or
`ignored: <message> NAME`, with NAME a test that --list names; libtest writes a result there before
its event on stdout, so the result of each event in those bytes is there too. A failed result with
a message (`failed: <message> NAME`, as a should_panic test's) is read only from its own event on
stdout: libtest's messages can span lines, and the first line of its text for a wrong panic message
ends with the word "string", which can name a test. libtest writes an entry's status and name, its
time and its newline in separate writes, so at the cutoff the last line, its newline not written
yet, also counts where it is a whole entry: its time has begun, or no other selected test's name
begins with its name, or the byte that comes within one wait of TAIL_WAIT s ends the name (a name
already reported that another name begins with is a longer name being written, with no wait). The
event on the line of stdout not yet ended counts too where it is whole (pipe backpressure or a short
write can split an event before its newline), and a started event counts once. Where those reads
hold a test started or finished, the silence is over and the run goes on. Else, in a silence
decision, a --logfile line still being written that does not count yet is progress, once until
libtest next reports a test started or finished: libtest is writing it, so the run goes on for one
more bound at most. Else the tests started and not finished (by an event on stdout or a line of the
--logfile) are held; the runner closes the record, stops the binary (below) and waits for it, and
counts and drops every byte the binary's processes write after the cutoff. (A binary that ends by
itself has every byte it wrote before it exited taken, whatever the runner's clock reads then.) The
record then ends: a newline where its last line had none, a line giving the number of bytes dropped
(where there were any), a `failed` event for each held test, saying why (in a silence stop, how
long libtest had reported nothing, a grace included) and naming its cause in "stopped_by" ("stall",
"budget" or "outer", for SIGTERM), a key libtest never writes, written as libtest writes its
events, and one suite end. The runner writes no result that libtest
reported: a finished test whose event on stdout is not in the record (a child's write cut it, or it
came after the cutoff) has no event there and is not named, and the suite end's counts then fall
short of its tests. It runs nothing again: the tests that had not started have no result, and the
suite end gives their number as `not_run`. The exit code is then 101, libtest's code for failed
tests. A binary that lives on after libtest's own suite end is not stopped for a silence: libtest
has reported every test.

What the cutoff cannot see, by design:
- A result event longer than PIPE_BUF (4,096 bytes on Linux; --show-output makes one possible) that
  a child's write to the same pipe cuts. Its test has finished, so it is not named, but no reader
  takes its result from the cut event: the record lacks that result.
- In a run budget or SIGTERM stop, a test that finishes in the microseconds between FIONREAD and the
  --logfile read: it gets no result and is not named. One that starts there reads not_run. In a
  silence stop such a result or start ends the silence and the run goes on.
- A test that failed with a message whose own event on stdout is not in the record (a child's write
  cut it, or it came after the cutoff, in any stop): its --logfile entry is not read, so the runner
  names it failed, its result, with the reason of a test that did not end; in a silence stop the
  binary is then stopped instead of the run going on, so the tests not yet started read not_run.
- A --logfile entry still being written at the cutoff whose name begins another selected test's
  name, and whose next byte does not come within TAIL_WAIT s: it counts as not finished. In a run
  budget or SIGTERM stop the runner names that test failed; in a silence stop the run goes on for
  one more bound (one for each silence, however the entry grows, until libtest reports a test
  started or finished), and the test is named failed if no report has come by the next decision.
- A child's text in libtest's own form is read as libtest's: a started event adds a name to the
  failures, an ok hides a hung test, a suite end turns the silence bound off. So is an #[ignore]
  reason with a newline in it whose first line ends with a selected test's name.

SIGTERM (the caller's bound for the whole run, such as Bazel's test timeout or coreutils timeout,
or a cancel) ends the record the same way, unless libtest had already ended it, but each `failed`
event says that the runner was stopped from outside, not by a bound per test, and the exit code is
143. The caller kills the runner soon after SIGTERM (Bazel after --local_termination_grace_seconds,
15 s by default), so a stop runs no test binary: it reads the process table (at most 4 times),
kills, reads what is left and writes the record. On Linux it starts no process at all; where /proc
cannot be listed (macOS) each read of the table runs `ps`, a process start of up to 30 s. Under
Bazel (TEST_TIMEOUT set), a selected test whose bound is not below the target's timeout could never
be failed at its bound: the runner then refuses to run, naming the test, before the binary starts.

A target may also give the whole run a budget: LIBTEST_BOUND_RUN_BUDGET, a whole number of seconds,
which a Bazel target sets in its BUILD.bazel `env`. The per-test bound above sees only a silence, so
a binary whose tests all run slower, each still reporting, is never stopped by it; Bazel's timeout
classes (300, 900, 3,600 s) cannot hold a target to a value between them. When the binary has run
for the budget, the runner stops it and ends the record as for a stall, each `failed` event and a
line on stderr naming the budget and the target (TEST_TARGET), and the exit code is 101. A budget
that is not a whole number above 0, or not below TEST_TIMEOUT (Bazel would stop the binary first),
is refused before the binary starts. A command the runner runs as it is (below) runs without the
budget, and says so on stderr. With the variable unset, nothing changes.

The binary runs in a process group apart from its caller's, which a kill of the caller's group
(`timeout -k`, Bazel after SIGTERM's grace) does not reach. A guard process, in a group of its own
and ignoring SIGTERM, SIGINT and SIGHUP, outlives such a kill, and when the runner ends without
saying the run is over, it stops the binary's group as the runner would. The runner stays in its
caller's group and session, and a child of the guard's leads the binary's group: while the guard or
the runner lives that group is not orphaned, so the kernel does not send it SIGHUP and SIGCONT when
the runner is killed while members are halted.

To stop the binary, the runner finds the binary, the group's members and every process descended from
them that the process table shows (/proc, or ps where there is no /proc, as on macOS), in any group
or session. It halts each with SIGSTOP, reads the table again while one of them runs, at most four
times, and then sends SIGKILL to each, and to the group, which still holds a descendant whose parent
ended. A process that left the group and whose parent ended before the stop (setsid, then its
parent's exit) is reached by neither. A subreaper would keep such a process in reach, but it changes
the reparenting that omp-shell's proctree tests observe, so the runner takes none.

A binary that dies on its own keeps its exit status (128 plus the signal, as a shell reports it),
and the runner adds nothing to its record. A command that does not ask for JSON runs as it is,
with nothing added. One that asks for JSON but whose `--list` fails is no libtest binary: it runs
as it is, after one line on stderr saying it has no bound per test.
"""
import fcntl
import json
import os
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

VALUED = {"--logfile", "--test-threads", "--skip", "--color", "--format", "--shuffle-seed", "-Z"}
SELECTING = {"--exact", "--ignored", "--include-ignored", "--exclude-should-panic"}
EVENT_START = re.compile(r'\{ ?"type": ?"(test|suite|bench)"')
# A line of libtest's --logfile that counts (console.rs, write_log_result): the status, with a message
# after ignored (failed with a message is not read: its message can span lines); the test's name; with
# --report-time its time, as TestExecTime prints it.
LOG_ENTRY = re.compile(r"(ok|failed|ignored(?:: .*)?) (\S+)(?: <\d+\.\d+s>)?")
# The same on the last line, its newline not written yet: its time may be begun, not ended.
LOG_TAIL = re.compile(r"(ok|failed|ignored(?:: .*)?) (\S+)( <[\d.]*s?>?)?")
TAIL_WAIT = 0.05
NOTE = "libtest-bound:"
GRACE = 2.0
LOGFILE_WARNING = b"warning: `--logfile` is deprecated"
BUDGET = "LIBTEST_BOUND_RUN_BUDGET"


def run_budget():
    """The whole run's budget in seconds (BUDGET, a whole number above 0), or None when it is unset."""
    value = os.environ.get(BUDGET, "")
    if value == "":
        return None
    if not re.fullmatch(r"[0-9]+", value) or int(value) <= 0:
        raise SystemExit(f"{NOTE} {BUDGET} is {value!r}, not a whole number of seconds above 0; nothing ran.")
    return int(value)


def split_args(args):
    """(options as (flag, value or None) pairs, positional filters), as libtest's getopts reads them."""
    opts, filters, i = [], [], 0
    while i < len(args):
        a = args[i]
        if a in VALUED:
            opts.append((a, args[i + 1] if i + 1 < len(args) else None))
            i += 2
            continue
        if a.startswith("-Z") and len(a) > 2:
            opts.append(("-Z", a[2:]))
        elif a.startswith("--") and "=" in a and a.split("=", 1)[0] in VALUED:
            opts.append(tuple(a.split("=", 1)))
        elif a.startswith("-"):
            opts.append((a, None))
        else:
            filters.append(a)
        i += 1
    return opts, filters


def asks_json(opts):
    fmt = [v for k, v in opts if k == "--format"]
    return bool(fmt) and fmt[-1] == "json" and ("-Z", "unstable-options") in opts


class ConfigError(Exception):
    pass


TOKEN = re.compile(r"""\s*(?:'([^'\n]*)'|"([^"\\\n]*)"|(-?\d+)\b|(true|false)\b|([A-Za-z0-9_-]+)|([{},=]))""")


def read_config(path):
    """A nextest config as nested dicts, for the forms .config/nextest.toml uses: `[a.b]` and
    `[[a.b.c]]` headers, `#` comments, and `key = value` on one line, the value a string ('...', or
    "..." without escapes), an integer, true, false or an inline table of those. Any other line is
    an error, so a form this reader does not know is refused, never misread. (Python 3.9, macOS's,
    has no tomllib; the selftest checks this reader against tomllib on the tree's own file.)"""
    root, cur = {}, None
    for n, raw in enumerate(open(path, encoding="utf-8"), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        try:
            m = re.fullmatch(r"(\[\[?)\s*([A-Za-z0-9_.-]+)\s*(\]\]?)", line)
            if m:
                if len(m.group(1)) != len(m.group(3)):
                    raise ConfigError("an unbalanced header")
                *parents, last = m.group(2).split(".")
                node = root
                for p in parents:
                    node = node.setdefault(p, {})
                if m.group(1) == "[[":
                    cur = {}
                    node.setdefault(last, []).append(cur)
                else:
                    cur = node.setdefault(last, {})
                continue
            if cur is None:
                raise ConfigError("a key outside a table")
            toks, pos = [], 0
            while pos < len(line):
                if line[pos:].lstrip().startswith("#"):
                    break
                t = TOKEN.match(line, pos)
                if not t or t.end() == pos:
                    raise ConfigError(f"cannot read {line[pos:]!r}")
                toks.append(t)
                pos = t.end()

            def value(i):
                t = toks[i]
                if t.group(1) is not None or t.group(2) is not None:
                    return (t.group(1) if t.group(1) is not None else t.group(2)), i + 1
                if t.group(3):
                    return int(t.group(3)), i + 1
                if t.group(4):
                    return t.group(4) == "true", i + 1
                if t.group(6) == "{":
                    table, i = {}, i + 1
                    while toks[i].group(6) != "}":
                        k = toks[i].group(5)
                        if k is None or toks[i + 1].group(6) != "=":
                            raise ConfigError("an inline table without key = value")
                        table[k], i = value(i + 2)
                        if toks[i].group(6) == ",":
                            i += 1
                    return table, i + 1
                raise ConfigError(f"a value this reader does not take: {t.group(0).strip()!r}")

            key = toks[0].group(5) or toks[0].group(1) or toks[0].group(2)
            if key is None or toks[1].group(6) != "=":
                raise ConfigError("not key = value")
            cur[key], end = value(2)
            if end != len(toks):
                raise ConfigError("text after the value")
        except (ConfigError, IndexError) as e:
            raise SystemExit(f"{NOTE} {path}:{n}: {e or 'an unfinished value'}: {line}")
    return root


def bounds_from(config, package):
    """(the default profile's bound in seconds, {test name: bound}) from a nextest config."""
    prof = read_config(config).get("profile", {}).get("default", {})

    def seconds(st):
        if not isinstance(st, dict) or "period" not in st or "terminate-after" not in st:
            raise SystemExit(f"{NOTE} {config}: a slow-timeout needs a period and terminate-after: {st!r}")
        m = re.fullmatch(r"(\d+)s", str(st["period"]))
        if not m:
            raise SystemExit(f"{NOTE} {config}: a period not in whole seconds: {st['period']!r}")
        return int(m.group(1)) * int(st["terminate-after"])

    if "slow-timeout" not in prof:
        raise SystemExit(f"{NOTE} {config}: the default profile has no slow-timeout")
    per_test = {}
    for o in prof.get("overrides", []):
        if "slow-timeout" not in o:
            continue
        m = re.fullmatch(r"(?:package\(([^()]+)\) & )?test\(=([^()]+)\)", str(o.get("filter", "")).strip())
        if not m:
            raise SystemExit(f"{NOTE} {config}: an override with a slow-timeout names its tests in a filter "
                             f"this runner cannot read: {o.get('filter')!r}")
        if m.group(1) in (None, package):
            per_test[m.group(2)] = seconds(o["slow-timeout"])
    return seconds(prof["slow-timeout"]), per_test


def listed(binary, opts, filters):
    """The names of the tests the arguments select (libtest's --list, terse), or None when --list fails."""
    sel = [x for x in opts if x[0] in SELECTING or x[0] in ("--skip", "-Z")]
    flat = [y for k, v in sel for y in ((k,) if v is None else (k, v))]
    r = subprocess.run([binary, *flat, *filters, "--list", "--format", "terse"], stdin=subprocess.DEVNULL,
                       capture_output=True, text=True, errors="replace")
    if r.returncode != 0:
        return None
    return [line.rsplit(": ", 1)[0] for line in r.stdout.splitlines() if line.endswith((": test", ": benchmark"))]


def proc_table():
    """{pid: (ppid, pgrp, state)} from /proc, or from ps where /proc cannot be listed (macOS);
    {} when neither can be read."""
    table = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        try:
            out = subprocess.run(["ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat="],
                                 stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30).stdout
        except (OSError, subprocess.SubprocessError):
            return table
        for line in out.splitlines():
            f = line.split()
            if len(f) >= 4 and f[0].isdigit() and f[1].isdigit() and f[2].isdigit():
                table[int(f[0])] = (int(f[1]), int(f[2]), f[3][:1])
        return table
    for e in entries:
        if e.isdigit():
            try:
                # Bytes: a process's name (comm) is any bytes, a space, a ")" or no UTF-8 among
                # them (omp-builtins' proc_snapshot tests start `p\377q`). The fields after it
                # start after its last ")".
                with open(f"/proc/{e}/stat", "rb") as f:
                    s = f.read()
            except OSError:
                continue
            rest = s[s.rfind(b")") + 2:].split()
            table[int(e)] = (int(rest[1]), int(rest[2]), rest[0].decode("ascii", "replace"))
    return table


def stop(pgid, pid=None):
    """SIGKILL to pid, to each process in group pgid, and to every process descended from those that
    the process table shows, in any group or session; then to the group, which still holds a member
    whose parent ended.

    Each is halted first: a process that still ran could start another after the last read of the
    table, and its own death would leave that one to init, out of reach. The deepest is killed first
    and the group's leader last, so that when the runner is killed in here, the group is not orphaned
    and each survivor is still below it for the guard to find."""
    me = os.getpid()
    found = set()
    for _ in range(4):
        table = proc_table()
        kids = {}
        for q, (pp, _, _) in table.items():
            kids.setdefault(pp, []).append(q)
        todo = [*(q for q, (_, g, _) in table.items() if g == pgid), *([pid] if pid else []), *found]
        found = set()
        while todo:
            q = todo.pop()
            if q in found or q == me or not (q in table or q == pid):
                continue
            found.add(q)
            todo += kids.get(q, [])
        running = [q for q in found if q in table and table[q][2] not in "TtZX"]
        if not running:
            break
        for q in running:
            try:
                os.kill(q, signal.SIGSTOP)
            except OSError:
                pass

    def depth(q):
        n = 0
        while q in table and n < len(table):
            q, n = table[q][0], n + 1
        return n

    for q in sorted(found, key=lambda q: (q == pgid, -depth(q))):
        try:
            os.kill(q, signal.SIGKILL)
        except OSError:
            pass
    try:
        os.killpg(pgid, signal.SIGKILL)
    except OSError:
        pass


def hold_stdio():
    """/dev/null on each of fds 0, 1 and 2 the caller left closed, so that no pipe of the runner's
    lands there (the guard puts /dev/null on its stdio, which would close such a pipe end)."""
    for fd in (0, 1, 2):
        try:
            os.fstat(fd)
        except OSError:
            os.open(os.devnull, os.O_RDWR)  # the lowest free fd: this one


def guard():
    """Starts the guard, before the binary, in a process group out of reach of a kill of the caller's
    group. The guard starts a child that leads the group the binary then joins; the child ends with
    the guard. When the runner ends without writing to the returned pipe (it was killed), the guard
    stops that group as the runner would. The guard never reaps the child, so while it lives the
    group's id names no other process. Returns (the group's id, or 0 when there is none, the pipe's
    write end)."""
    r, w = os.pipe()
    told, tell = os.pipe()
    if os.fork():
        os.close(r)
        os.close(tell)
        group = int(os.read(told, 32) or 0)
        os.close(told)
        return group, w
    try:
        os.setpgid(0, 0)
        for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(s, signal.SIG_IGN)
        null = os.open(os.devnull, os.O_RDWR)
        for fd in (0, 1, 2):
            os.dup2(null, fd)
        # Nothing else of the runner's or its caller's stays open here: a reader of the runner's
        # output sees its end when the runner ends.
        try:
            fds = [int(n) for n in os.listdir("/dev/fd") if n.isdigit()]
        except OSError:
            fds = range(3, os.sysconf("SC_OPEN_MAX"))
        for fd in fds:
            if fd > 2 and fd not in (r, tell):
                try:
                    os.close(fd)
                except OSError:
                    pass
        held, hold = os.pipe()
        group = os.fork()
        if not group:
            os.setpgid(0, 0)
            for fd in (r, tell, hold):
                os.close(fd)
            os.read(held, 1)
            os._exit(0)
        try:
            os.setpgid(group, group)  # here as well as in the child: the group exists before the binary starts
        except OSError:
            pass
        os.write(tell, str(group).encode())
        os.close(tell)
        said = b""
        while True:
            try:
                data = os.read(r, 16)
            except InterruptedError:
                continue
            if not data:
                break
            said += data
        if not said and os.getpgid(group) == group:
            stop(group)
    finally:
        os._exit(0)


def release(w):
    """Tells the guard that the run is over (it has nothing to stop), and lets it end."""
    try:
        os.write(w, b"done")
    except OSError:
        pass  # the guard was killed
    os.close(w)


class Binary:
    """The binary's one run: its output goes to stdout as it comes, until the cutoff; its events are read."""

    def __init__(self, cmd, logfile, drop_warning, group, names):
        # The guard's process group (or, with no guard, one of its own), which stop() kills whole: a
        # descendant whose parent ended is still in it. (preexec_fn, not process_group: macOS's
        # Python 3.9 has no process_group.)
        self.proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, preexec_fn=lambda: os.setpgid(0, group))
        try:
            self.pgid = os.getpgid(self.proc.pid)
        except OSError:
            self.pgid = group or self.proc.pid
        self.fd = self.proc.stdout.fileno()
        os.set_blocking(self.fd, False)
        self.logfile, self.logpos, self.logbuf = logfile, 0, b""
        self.names = set(names)  # the tests the arguments select: a --logfile line names one of them
        # The selected tests whose name begins another's: a --logfile line that ends with one may be
        # part of the other's entry. (Names that begin with a name follow it in sorted order.)
        ordered = sorted(self.names)
        self.prefixes = {a for a, b in zip(ordered, ordered[1:]) if b.startswith(a)}
        # The first bytes, held until they show whether they are libtest's warning about the
        # --logfile the runner added (libtest writes it before anything else, without a newline).
        self.head = b"" if drop_warning else None
        self.buf = bytearray()  # the line not yet ended
        self.last_byte = b"\n"
        self.started = {}  # name -> monotonic time libtest started it
        self.reported = {}  # name -> "ok" | "failed" | "ignored", from stdout's events or the logfile
        self.in_record = {}  # the results stdout's record holds, which the suite end must add up to
        self.last = time.monotonic()  # when the silence began: libtest's last report, or a grace (close())
        self.heard = self.last  # libtest's last report: a test started or finished
        self.eof = False
        self.suite_ended = False  # libtest's own suite end is in the record
        self.closed = False  # past the cutoff (close()): the binary's bytes are counted and dropped
        self.dropped = 0
        self.held = {}  # the tests started and not finished at the cutoff: name -> when it started
        # Where the --logfile ended when read_tail() last left an entry still being written uncounted;
        # and whether a silence decision has taken such an entry for progress since libtest's last
        # report (close(): one grace for each silence).
        self.tail_open, self.graced = None, False

    def read(self, limit=65536):
        """Takes what the pipe holds now, up to limit bytes. Returns how many: 0 at its end, or when
        nothing is there."""
        try:
            data = os.read(self.fd, limit)
        except BlockingIOError:
            return 0
        if not data:
            self.eof = True
            self.take_head(final=True)
            return 0
        if self.head is not None:
            self.head += data
            self.take_head()
        else:
            self.take(data)
        return len(data)

    def take_head(self, final=False):
        if self.head is None:
            return
        head = self.head
        if not final and len(head) <= len(LOGFILE_WARNING) and LOGFILE_WARNING.startswith(head):
            return
        self.head = None
        if head.startswith(LOGFILE_WARNING):
            head = head[len(LOGFILE_WARNING):]
            if head.startswith(b"\n"):
                head = head[1:]
        if head:
            self.take(head)

    def take(self, data):
        """The binary's output: on stdout as it comes, each ended line read for an event; past the
        cutoff, counted and dropped. Only the new bytes are searched for a newline, so a long line
        costs its length once."""
        if self.closed:
            self.dropped += len(data)
            return
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        self.last_byte = data[-1:]
        old = len(self.buf)
        self.buf += data
        end = self.buf.rfind(b"\n", old)
        if end >= 0:
            lines = bytes(self.buf[:end]).split(b"\n")
            del self.buf[:end + 1]
            for line in lines:
                self.event(line.decode("utf-8", "replace"))

    def event(self, text):
        m = EVENT_START.search(text)
        if not m:
            return
        try:
            ev, _ = json.JSONDecoder().raw_decode(text, m.start())
        except ValueError:
            return
        if isinstance(ev, dict) and ev.get("type") == "suite" and ev.get("event") in ("ok", "failed"):
            self.suite_ended = True
        if not isinstance(ev, dict) or ev.get("type") != "test":
            return
        name, e = ev.get("name"), ev.get("event")
        if e == "started" and name not in self.reported and name not in self.started:
            self.started[name] = time.monotonic()
            self.heard = self.last = time.monotonic()
            self.graced = False
        elif e in ("ok", "failed", "ignored"):
            self.in_record.setdefault(name, e)
            self.result(name, e)

    def result(self, name, e):
        if name not in self.reported:
            self.reported[name] = e
            self.heard = self.last = time.monotonic()
            self.graced = False

    def read_log(self, tail=False):
        """libtest's --logfile, to its end, up to the cutoff: each whole line that is an entry as
        LOG_ENTRY reads one, its name a selected test, is that test's result; every other line (a
        message's other lines) is skipped. With tail, at the cutoff, so is the last line, its newline
        not written yet, where it is a whole entry (read_tail())."""
        if self.closed:
            return
        try:
            with open(self.logfile, "rb") as f:
                f.seek(self.logpos)
                data = f.read()
        except OSError:
            return
        self.logpos += len(data)
        self.logbuf += data
        *lines, self.logbuf = self.logbuf.split(b"\n")
        for raw in lines:
            m = LOG_ENTRY.fullmatch(raw.decode("utf-8", "replace"))
            if m and m.group(2) in self.names:
                self.result(m.group(2), m.group(1).split(":")[0])
        if tail:
            self.read_tail()

    def read_tail(self):
        """The --logfile's last line, its newline not written yet (libtest writes an entry's status
        and name, its time and its newline in separate writes): its test's result where it is a whole
        entry. Its name has ended where its time has begun, or where no other selected test's name
        begins with it; else the next byte of the file, after one wait (wait_tail()), must end it. A
        line that ends with the name of a test whose result is read already, a name another begins
        with, is a longer name being written (libtest writes a test's entry once): it does not count,
        with no wait. One that does not count sets tail_open to where the file ended."""
        self.tail_open = None
        m = LOG_TAIL.fullmatch(self.logbuf.decode("utf-8", "replace"))
        if not m or m.group(2) not in self.names:
            return
        if m.group(3) is None and m.group(2) in self.prefixes:
            if m.group(2) in self.reported:
                self.tail_open = self.logpos
                return
            self.wait_tail()
            try:
                with open(self.logfile, "rb") as f:
                    f.seek(self.logpos)
                    after = f.read(1)
            except OSError:
                return
            if after not in (b"\n", b" "):
                self.tail_open = self.logpos
                return
        self.result(m.group(2), m.group(1).split(":")[0])

    def wait_tail(self):
        time.sleep(TAIL_WAIT)

    def drain(self):
        """Takes exactly the bytes the pipe holds now (FIONREAD), as read() takes all output: no
        more, so a writer that never lets the pipe empty cannot hold the runner here."""
        try:
            waiting = struct.unpack("i", fcntl.ioctl(self.fd, termios.FIONREAD, b"\0\0\0\0"))[0]
        except OSError:
            waiting = 0
        while waiting > 0:
            got = self.read(min(waiting, 65536))
            if not got:
                break
            waiting -= got

    def close(self, still=None):
        """The runner has decided to stop the binary: the cutoff. Reads the bytes the pipe holds now
        (drain()), then the --logfile to its end, its last line too (read_tail()), then the event on
        the line not yet ended, where it is whole. When still() is then false, what was read ended
        the reason to stop; else, when an entry of the --logfile is still being written and this
        silence has had no grace, the grace ends it (the silence starts again). Either way the record
        stays open, and this returns None. Else the record closes, and later bytes are dropped
        (take()); returns the tests started and not finished ({name: when it started})."""
        self.drain()
        self.take_head(final=True)
        self.read_log(tail=True)
        if self.buf:
            # Read again at each decision and when its newline comes, if the record stays open:
            # result(), in_record and started (a test starts once) keep the first reading.
            self.event(self.buf.decode("utf-8", "replace"))
        if still is not None:
            if not still():
                return None
            if self.tail_open is not None and not self.graced:
                # libtest is writing an entry whose end has not come: progress, once for each silence.
                self.graced = True
                self.last = time.monotonic()
                return None
        self.closed = True
        self.held = self.unreported()
        return self.held

    def unreported(self):
        return {n: t for n, t in self.started.items() if n not in self.reported}

    def finish(self):
        """Waits for the process, then reads what is left: the bytes the pipe holds whenever it looks,
        and more for at most GRACE s while a child holds the pipe open."""
        code = self.proc.wait()
        end = time.monotonic() + GRACE
        while not self.eof:
            self.drain()
            if time.monotonic() >= end:
                break
            r, _, _ = select.select([self.fd], [], [], max(0.0, end - time.monotonic()))
            if r:
                self.read()
        self.take_head(final=True)
        if self.buf and not self.closed:
            self.event(self.buf.decode("utf-8", "replace"))
        self.buf = bytearray()
        self.read_log()
        self.proc.stdout.close()
        return code

    def record(self, ev):
        """An event of the runner's in the record, as libtest writes one (`{ "type": "test", `), so that
        rust-test.sh's untangle(), which may hold a child's text, leaves its line as it is."""
        rest = {k: v for k, v in ev.items() if k != "type"}
        sys.stdout.write(f'{{ "type": {json.dumps(ev["type"])}, {json.dumps(rest)[1:-1]} }}\n')
        sys.stdout.flush()


def main(argv):
    if "--" not in argv:
        raise SystemExit(__doc__)
    i = argv.index("--")
    head, cmd = argv[:i], argv[i + 1:]
    conf = dict(zip(head[0::2], head[1::2]))
    if len(head) % 2 or set(conf) - {"--nextest-config", "--package"} or len(conf) != 2 or not cmd:
        raise SystemExit(__doc__)
    default, per_test = bounds_from(conf["--nextest-config"], conf["--package"])
    binary, args = cmd[0], cmd[1:]
    opts, filters = split_args(args)
    budget = run_budget()
    if not asks_json(opts):
        if budget is not None:
            sys.stderr.write(f"{NOTE} {binary} runs without its run budget ({BUDGET}): the command does not ask "
                             f"for libtest's JSON.\n")
            sys.stderr.flush()
        os.execvp(binary, cmd)
    names = listed(binary, opts, filters)
    if names is None:
        without = f" or its run budget ({BUDGET})" if budget is not None else ""
        sys.stderr.write(f"{NOTE} {binary} runs without a bound per test{without}: its --list failed.\n")
        sys.stderr.flush()
        os.execvp(binary, cmd)
    # The binary's whole list, for the suite end's filtered_out (the tests the arguments leave out),
    # is taken now, before the binary starts, so that a stop runs no test binary: after SIGTERM the
    # caller kills the runner soon (Bazel after --local_termination_grace_seconds, 15 s by default),
    # and a process start on a loaded machine can take longer. The suite end's filtered_out is right
    # only where the binary's tests do not change between this list and the run (libtest lists and
    # runs with the same filters). This list runs whenever an argument may narrow the tests: under
    # Bazel rust-test.sh passes --skip to every binary, so then on every run; a bare --exact or
    # --include-ignored also takes it though it narrows nothing. It runs before the SIGTERM handler
    # is installed, when no test has started. Arguments that select nothing give the list just
    # taken.
    narrowed = filters or any(k in SELECTING or k == "--skip" for k, _ in opts)
    total = listed(binary, [x for x in opts if x[0] == "-Z"], []) if narrowed else names
    outer = os.environ.get("TEST_TIMEOUT", "")
    if outer.isdigit() and int(outer) > 0:
        # libtest's --list names the #[ignore]d tests too; without --ignored or --include-ignored
        # they do not run, so their bounds do not count.
        runs = names
        if not {"--ignored", "--include-ignored"} & {k for k, _ in opts}:
            ignored = set(listed(binary, [*opts, ("--ignored", None)], filters) or [])
            runs = [n for n in names if n not in ignored]
        over = sorted((per_test.get(n, default), n) for n in runs if per_test.get(n, default) >= int(outer))
        if over:
            raise SystemExit(f"{NOTE} Bazel's timeout for this target is {outer} s (TEST_TIMEOUT), and {len(over)} "
                             f"selected test(s) have a bound of at least that in {conf['--nextest-config']}, "
                             f"longest {over[-1][1]} ({over[-1][0]} s): Bazel would stop the binary before the "
                             f"runner could fail them at their bound. Give the target a timeout of at least its "
                             f"longest correct run plus that bound.")
        if budget is not None and budget >= int(outer):
            raise SystemExit(f"{NOTE} Bazel's timeout for this target is {outer} s (TEST_TIMEOUT), and its run budget "
                             f"is {budget} s ({BUDGET}): Bazel would stop the binary before the runner could fail it "
                             f"at its budget. Give the target a budget below its timeout.")
    # SIGTERM (Bazel's timeout, coreutils timeout, a cancel) is taken in the loop below: the binary is
    # stopped, and the record names the tests it was running.
    term = []
    signal.signal(signal.SIGTERM, lambda *_: term.append(True))
    hold_stdio()
    group, guarded = guard()
    try:
        established = os.getpgid(group) == group
    except OSError:
        established = False
    if not established:
        release(guarded)
        raise SystemExit(f"{NOTE} the guard process could not take a process group of its own; nothing ran.")
    own_log = [v for k, v in opts if k == "--logfile"]
    tmp = None
    if own_log:
        logfile = own_log[-1]
    else:
        tmp = tempfile.mkdtemp(prefix="libtest-bound.")
        logfile = os.path.join(tmp, "results.log")
        cmd = [*cmd, "--logfile", logfile]
    run = Binary(cmd, logfile, drop_warning=tmp is not None, group=group, names=names)
    t0 = time.monotonic()
    stalled = outside = spent = None

    def silence():
        """How long libtest has reported nothing, when that is past the longest bound among the tests
        it has started and not finished; else None. None once libtest's own suite end is read: it has
        reported every test, also one whose event the runner could not read."""
        waiting = run.unreported()
        if not waiting or run.suite_ended:
            return None
        quiet = time.monotonic() - run.last
        return quiet if quiet >= max(per_test.get(n, default) for n in waiting) else None

    try:
        while True:
            r, _, _ = select.select([] if run.eof else [run.fd], [], [], 1.0)
            if r:
                run.read()
            run.read_log()
            if run.proc.poll() is not None:
                break
            if term:
                outside = True
                run.close()
                stop(run.pgid, run.proc.pid)
                break
            if budget is not None and time.monotonic() - t0 >= budget:
                spent = time.monotonic() - t0
                run.close()
                stop(run.pgid, run.proc.pid)
                break
            if silence() is not None and run.close(still=lambda: silence() is not None) is not None:
                stalled = time.monotonic() - run.heard
                stop(run.pgid, run.proc.pid)
                break
        code = run.finish()
        release(guarded)
    finally:
        if tmp:
            for f in os.listdir(tmp):
                os.unlink(os.path.join(tmp, f))
            os.rmdir(tmp)
    failed_by_runner = stalled is not None or spent is not None
    if spent is not None:
        sys.stderr.write(f"{NOTE} {os.environ.get('TEST_TARGET') or binary} ran {spent:.0f} s, past its run budget of "
                         f"{budget} s ({BUDGET}): the runner stopped the binary and failed the run.\n")
        sys.stderr.flush()
    if not failed_by_runner and outside is None:
        return code if code >= 0 else 128 - code
    now = time.monotonic()
    # The record's lines end before anything else is written to the log (Bazel's test.log holds stderr too).
    if run.last_byte != b"\n":
        sys.stdout.write("\n")
    if run.dropped:
        sys.stdout.write(f"{NOTE} left out {run.dropped} bytes that the binary's processes wrote after the runner "
                         f"decided to stop the binary.\n")
    sys.stdout.flush()
    if run.suite_ended:
        # libtest ended its record before the stop (SIGTERM, or the budget, came as the binary was
        # exiting): the record holds every result, and a second suite end would count them twice.
        return 101 if failed_by_runner else 128 + signal.SIGTERM
    waiting = run.held
    # Each `failed` event of the runner's names its cause in "stopped_by", a key libtest never writes:
    # "budget" (the run passed its run budget), "outer" (SIGTERM: the caller's bound for the whole
    # run, or a cancel) or "stall" (libtest reported nothing past a test's silence bound). It exists
    # for fix/sami-checks-gvisor-absent's composition, whose retry reading leaves out an "outer"
    # event of a retry that ended with 124 or 143, and only that event.
    for name in sorted(waiting):
        ran, bound = now - waiting[name], per_test.get(name, default)
        if spent is not None:
            cause = "budget"
            why = (f"{NOTE} the binary had run {spent:.0f} s, past its run budget of {budget} s ({BUDGET}, "
                   f"{os.environ.get('TEST_TARGET') or binary}): libtest had started {name} {ran:.0f} s before "
                   f"and not reported it.\n")
        elif stalled is None:
            cause = "outer"
            why = (f"{NOTE} SIGTERM stopped the runner (its caller's bound for the whole run, such as Bazel's "
                   f"test timeout, or a cancel), not a bound per test: libtest had started {name} {ran:.0f} s "
                   f"before and not reported it (its bound is {bound} s, .config/nextest.toml).\n")
        else:
            cause = "stall"
            why = (f"{NOTE} libtest started {name} {ran:.0f} s before the runner stopped the binary, and "
                   f"had reported no test for {stalled:.0f} s, past the bound of each test it had not "
                   f"reported (this one's is {bound} s, .config/nextest.toml).\n")
        run.record({"type": "test", "name": name, "event": "failed", "exec_time": round(ran, 3), "stdout": why,
                    "stopped_by": cause})
    counts = {"ok": 0, "failed": 0, "ignored": 0}
    for e in run.in_record.values():
        counts[e] += 1
    counts["failed"] += len(waiting)
    run.record({"type": "suite", "event": "failed", "passed": counts["ok"], "failed": counts["failed"],
                "ignored": counts["ignored"], "measured": 0,
                "filtered_out": max(0, len(total) - len(names)) if total is not None else 0,
                "exec_time": round(now - t0, 3), "not_run": len(names) - len(run.reported) - len(waiting)})
    return 101 if failed_by_runner else 128 + signal.SIGTERM


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
