import os
from pathlib import Path
import pty
import select
import subprocess as sp
import sys
import tempfile
import threading
import tty

binary = str(Path(sys.argv[1]).resolve())
label = sys.argv[2]


def terminal(case, command, payload, stop_after):
    master, slave = pty.openpty()
    tty.setraw(slave)
    os.set_blocking(master, False)
    child = sp.Popen([binary, '-c', command], stdin=slave, stdout=sp.PIPE, stderr=sp.PIPE, start_new_session=True)
    os.close(slave)
    off = threading.Event()
    def feed():
        try:
            for chunk in payload:
                pending = memoryview(chunk)
                while pending and not off.is_set():
                    _, ready, _ = select.select([], [master], [], .1)
                    if ready:
                        try:
                            pending = pending[os.write(master, pending):]
                        except BlockingIOError:
                            pass
                if off.is_set():
                    break
        except OSError:
            pass
    writer = threading.Thread(target=feed, daemon=True)
    writer.start()
    try:
        out, err = child.communicate(timeout=stop_after)
        code = child.returncode
    except sp.TimeoutExpired:
        os.killpg(child.pid, 9)
        out, err = child.communicate()
        code = 'TIMEOUT'
    finally:
        off.set()
        writer.join(1)
        os.close(master)
    print(f'{label} {case} rc={code} stdout={out!r} stderr={err[:400]!r}', flush=True)


def content(byte, begin=b'', end=b''):
    yield begin
    piece = byte * (1 << 20)
    for _ in range(256):
        yield piece
    yield end


terminal('ordinary-tty', 'read -r v; echo READ=$? V=$v', [b'hello\n'], 4)
terminal('deadline-tty', 'read -t .15 v; echo READ=$?', content(b'\0'), 2.5)
if label == 'head':
    native = """. /dev/stdin; echo REFUSE=$?; /usr/bin/bash -c 'IFS= read -r v; printf "TTY=%s\\n" "$v"'"""
    terminal('raw-tty', native, content(b'x', b'#', b"x ; printf 'SAME_LINE_CANARY\\n'\n"), 40)
    with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as d:
        prefix = 'zmodload zsh/zpty; zpty tag /usr/bin/cat; '
        suffix = '; print WRITE=$?; zpty -r tag line; print -r -- "READ=$? LINE=[$line]"'
        for case, write in [('zpty-argument', 'zpty -w tag hello'), ('zpty-stdin', 'printf "hello\\n" | zpty -w tag')]:
            result = sp.run(['zsh', '-c', prefix + write + suffix], executable=binary, cwd=d, stdin=sp.DEVNULL, capture_output=True, timeout=10)
            print(f'{label} {case} rc={result.returncode} stdout={result.stdout!r} stderr={result.stderr!r}', flush=True)
