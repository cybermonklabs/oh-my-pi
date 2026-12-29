from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import select
import shlex
import subprocess as sp
import sys
import tempfile
import time

binary = str(Path(sys.argv[1]).resolve())
label = sys.argv[2]
cap = 256 << 20
q = shlex.quote


def bytes_to(path, lead=b'#', tail=b"\nprintf 'TAIL\\n'\n"):
    with open(path, 'wb') as f:
        f.write(lead)
        piece = b'x' * (1 << 20)
        for _ in range(256):
            f.write(piece)
        f.write(b'x')
        f.write(tail)


def result(name):
    with tempfile.TemporaryDirectory(prefix=f'{name}.', dir=Path(__file__).parent) as td:
        directory = Path(td)
        path = directory / 'input'
        fifo = directory / 'fifo'
        flags = []
        writer = second = launch = None
        stream = sp.DEVNULL
        prefix = b''
        stats = directory / 'stats'
        env = dict(os.environ, PI_SHELL_FAULT_STATS=str(stats))
        for var in ('BASH_ENV', 'ENV', 'ZDOTDIR', 'SHELLOPTS', 'BASHOPTS', 'PI_SHELL_FAULT'):
            env.pop(var, None)
        if name == 'heredoc-eof':
            path.write_bytes(b"{ IFS= read -r v; printf 'BODY=%s\\n' \"$v\"; } <<'END'\nfirst\n")
            flags = ['-s']
            stream = path.open('rb')
        elif name == 'preinherited-control':
            control_source = directory / 'independent'
            control_source.write_text('printf "INDEPENDENT\\n"\n')
            bytes_to(path)
            cmd = '. /dev/stdin; echo REFUSE=$?; . /dev/fd/3; echo NEXT=$?'
            launch = ['/usr/bin/bash', '-c', 'exec 3<"$3"; exec "$1" -c "$2"', '_', binary, cmd, str(control_source)]
        elif name in ('preinherited-alias', 'preinherited-small'):
            if name == 'preinherited-small':
                path.write_text('FIRST\nprintf "TAIL\\n"\n')
                cmd = 'read -r v; echo FIRST=$v; . /dev/fd/3; echo NEXT=$?'
            else:
                bytes_to(path)
                cmd = '. /dev/stdin; echo REFUSE=$?; . /dev/fd/3; echo NEXT=$?'
            launch = ['/usr/bin/bash', '-c', 'exec 3<&0; exec "$1" -c "$2"', '_', binary, cmd]
        elif name.startswith('fifo'):
            tail = b"\nprintf 'TAIL\\n'\n"
            # Keep this writer live in the capped arm. More than the kernel
            # pipe buffer remains after the cap, so the fresh open has a writer.
            bytes_to(path, tail=tail + b'#' * (1 << 20))
            os.mkfifo(fifo)
            writer = sp.Popen(['/usr/bin/dd', f'if={path}', f'of={fifo}', 'status=none'], stderr=sp.DEVNULL)
            again = '4' if name == 'fifo-reopen' else '3'
            reopen = f'exec 4<{q(str(fifo))}; ' if again == '4' else ''
            flags = ['-c', f'exec 3<{q(str(fifo))}; . /dev/fd/3; echo REFUSE=$?; {reopen}. /dev/fd/{again}; echo NEXT=$?']
        elif name.startswith('snapshot'):
            bytes_to(path)
            writer = sp.Popen(['/usr/bin/dd', f'if={path}', 'status=none'], stdout=sp.PIPE, stderr=sp.DEVNULL)
            stream = writer.stdout
            if name == 'snapshot-step':
                flags = ['--fault=1:1', '--fault-mode=step']
            elif name == 'snapshot-pause':
                flags = ['--fault=1:1', '--fault-mode=pause']
            flags.extend(['-c', '. /dev/stdin; echo REFUSE=$?; :; :; . /dev/stdin; echo NEXT=$?'])
        else:
            raise ValueError(name)
        if launch:
            writer = sp.Popen(['/usr/bin/dd', f'if={path}', 'status=none'], stdout=sp.PIPE, stderr=sp.DEVNULL)
            stream = writer.stdout
        start = time.monotonic()
        p = sp.Popen(launch or [binary, *flags], stdin=stream, stdout=sp.PIPE, stderr=sp.PIPE, env=env, cwd=td, start_new_session=True)
        if hasattr(stream, 'close'):
            stream.close()
        if label == 'base' and name == 'fifo-reopen':
            # Baseline accepts the whole first writer's input and reaches
            # EOF. Start a different writer only after that arm reports.
            while b'REFUSE=' not in prefix:
                r, _, _ = select.select([p.stdout], [], [], 25)
                if not r:
                    break
                block = os.read(p.stdout.fileno(), 4096)
                if not block:
                    break
                prefix += block
            fresh = directory / 'fresh'
            fresh.write_text('printf "NEW_WRITER\\n"\n')
            second = sp.Popen(['/usr/bin/dd', f'if={fresh}', f'of={fifo}', 'status=none'], stderr=sp.DEVNULL)
        try:
            out, err = p.communicate(timeout=30)
            code = p.returncode
        except sp.TimeoutExpired:
            os.killpg(p.pid, 9)
            out, err = p.communicate()
            code = 'TIMEOUT'
        finally:
            for other in (writer, second):
                if other:
                    if other.poll() is None:
                        other.kill()
                    other.wait()
        st = stats.read_text() if stats.exists() else ''
        return f'{label} {name} rc={code} elapsed={time.monotonic()-start:.2f} stdout={prefix + out!r} stderr={err[:500]!r} stats={st[:300]!r}'


with ThreadPoolExecutor(max_workers=4) as pool:
    for row in pool.map(result, sys.argv[3:]):
        print(row, flush=True)
