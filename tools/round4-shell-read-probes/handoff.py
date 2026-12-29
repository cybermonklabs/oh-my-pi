import os
from pathlib import Path
import shlex
import subprocess as sp
import sys
import tempfile

binary, label = str(Path(sys.argv[1]).resolve()), sys.argv[2]
with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as d:
    path = Path(d) / 'comment'
    with path.open('wb') as f:
        f.write(b'#')
        block = b'x' * (1 << 20)
        for _ in range(256):
            f.write(block)
        f.write(b"x ; printf 'SAME_LINE_CANARY\\n'\n")
    child = 'printf ready > ready; while [ ! -e proceed ]; do /bin/sleep .01; done; /usr/bin/bash -s'
    raw = 'exec 3<&0; /usr/bin/bash -c ' + shlex.quote(child) + ' <&3 & while [ ! -e ready ]; do /bin/sleep .01; done; . /dev/stdin; echo REFUSE=$?; printf go > proceed; wait; echo CHILD=$?'
    reopen = '. /dev/stdin; echo REFUSE=$?; exec 3<"/proc/$REAL_PID/fd/0"; echo OPEN=$?; . /dev/fd/3; echo NEXT=$?'
    seek = '. /dev/stdin; echo REFUSE=$?; /usr/bin/python3 -I -c ' + shlex.quote("import os; os.lseek(0, -24, os.SEEK_END); print(os.read(0, 24).decode().strip())")
    for name, code in [('prestarted-child', raw), ('numeric-proc-reopen', reopen), ('regular-seek-back', seek)]:
        if name == 'regular-seek-back':
            input_ = path.open('rb')
            producer = None
        else:
            producer = sp.Popen(['/usr/bin/dd', f'if={path}', 'status=none'], stdout=sp.PIPE, stderr=sp.DEVNULL)
            input_ = producer.stdout
        # Keep the writer live past the first refusal in the Linux proc-open
        # case by using the same passed descriptor, which names the pipe queue.
        proc = sp.Popen(['/usr/bin/bash', '-c', 'export REAL_PID=$$; exec "$1" -c "$2"', '_', binary, code], cwd=d, stdin=input_, stdout=sp.PIPE, stderr=sp.PIPE, start_new_session=True)
        input_.close()
        try:
            out, err = proc.communicate(timeout=12)
            status = proc.returncode
        except sp.TimeoutExpired:
            os.killpg(proc.pid, 9)
            out, err = proc.communicate()
            status = 'TIMEOUT'
        finally:
            if producer and producer.poll() is None:
                producer.kill()
            if producer:
                producer.wait()
        print(f'{label} {name} rc={status} stdout={out!r} stderr={err[:240]!r}', flush=True)
