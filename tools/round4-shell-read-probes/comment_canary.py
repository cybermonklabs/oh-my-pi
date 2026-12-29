from pathlib import Path
import os
import socket
import subprocess as sp
import sys
import tempfile
import threading

binary = str(Path(sys.argv[1]).resolve())
label = sys.argv[2]
with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as directory:
    path = Path(directory) / 'comment'
    with path.open('wb') as out:
        out.write(b'#')
        for _ in range(256):
            out.write(b'x' * (1 << 20))
        out.write(b"x ; printf 'SAME_LINE_CANARY\\n'\n")
    for name, cmd in [
        ('stdin', '. /dev/stdin; echo REFUSE=$?; /usr/bin/bash -s; echo CHILD=$?'),
        ('extra-fd', "exec 3<&0; . /dev/stdin; echo REFUSE=$?; /usr/bin/bash -c 'bash -s <&3' </dev/null; echo CHILD=$?"),
        ('wrapper', 'setopt MULTIOS; exec 3<&0; . /dev/stdin <&3 </dev/null; echo REFUSE=$?; . /dev/fd/3; echo NEXT=$?'),
        ('preinherited', '. /dev/stdin; echo REFUSE=$?; . /dev/fd/3; echo NEXT=$?'),
        ('socket', '. /dev/stdin; echo REFUSE=$?; /usr/bin/bash -s; echo CHILD=$?'),
        ('memory-pump', '{ /usr/bin/dd if=comment status=none; } | { . /dev/stdin; echo REFUSE=$?; /usr/bin/bash -s; echo CHILD=$?; }'),
        ('subshell', '(. /dev/stdin; echo REFUSE=$?); (. /dev/stdin; echo NEXT=$?)'),
    ]:
        env = {k: v for k, v in os.environ.items() if k not in ('BASH_ENV','ENV','ZDOTDIR','SHELLOPTS','BASHOPTS')}
        args = ['zsh' if name == 'wrapper' else 'bash', '-c', cmd]
        exe = binary
        if name == 'preinherited':
            args = ['/usr/bin/bash', '-c', 'exec 3<&0; exec "$1" -c "$2"', '_', binary, cmd]
            exe = args[0]
        prod = None
        if name == 'memory-pump':
            stream = sp.DEVNULL
        elif name == 'socket':
            stream, writer = socket.socketpair()
            def feed():
                with writer, path.open('rb') as f:
                    try:
                        for b in iter(lambda: f.read(65536), b''):
                            writer.sendall(b)
                    except BrokenPipeError:
                        pass
            threading.Thread(target=feed, daemon=True).start()
        else:
            prod = sp.Popen(['/usr/bin/dd', f'if={path}', 'status=none'], stdout=sp.PIPE, stderr=sp.DEVNULL)
            stream = prod.stdout
        child = sp.Popen(args, executable=exe, stdin=stream, stdout=sp.PIPE, stderr=sp.PIPE, env=env, cwd=directory, start_new_session=True)
        if hasattr(stream, 'close'):
            stream.close()
        try:
            out, err = child.communicate(timeout=20)
            status = child.returncode
        except sp.TimeoutExpired:
            os.killpg(child.pid, 9)
            out, err = child.communicate()
            status = 'TIMEOUT'
        finally:
            if prod and prod.poll() is None:
                prod.kill()
            if prod:
                prod.wait()
        print(f'{label} {name} rc={status} stdout={out!r} stderr={err[:250]!r}', flush=True)
