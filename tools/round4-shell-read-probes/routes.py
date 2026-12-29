import os
from pathlib import Path
import pty
import shlex
import shutil
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time
import tty
from concurrent.futures import ThreadPoolExecutor

binary, label, *chosen = sys.argv[1:]
binary = str(Path(binary).resolve())
cap = int(os.environ.get('REVIEW_CAP', 256 << 20))
q = shlex.quote
shell = '/usr/bin/bash -s'
refuse = '. /dev/stdin; printf "READ=%s\\n" "$?"; '
zrefuse = '. /dev/stdin; print READ=$?; '
canary = b"\nprintf 'TAIL\\n'\n"


def make(path, lead=b'', tail=canary, piece=b'x', size=cap+1):
    chunk = piece * max(1, (1 << 20) // len(piece))
    with open(path, 'wb') as out:
        out.write(lead)
        for _ in range(size // len(chunk)):
            out.write(chunk)
        out.write(chunk[:size % len(chunk)])
        out.write(tail)


def run(name):
    with tempfile.TemporaryDirectory(prefix=f'{name}.', dir=Path(__file__).parent) as d:
        path = Path(d) / 'input'
        unrelated = Path(d) / 'unrelated'
        unrelated.write_text('UNRELATED\n')
        make(path, b'#')
        source = '. /dev/fd/3; printf "NEXT=%s\\n" "$?"'
        aliases = {
            'exec-before': ('bash', 'exec 3<&0; ' + refuse + source, 'pipe'),
            'exec-after': ('bash', refuse + 'exec 3<&0; ' + source, 'pipe'),
            'exec-mark-through-copy': ('bash', 'exec 3<&0; . /dev/fd/3; echo READ=$?; . /dev/stdin; echo NEXT=$?', 'pipe'),
            'sysopen-before': ('zsh', 'zmodload zsh/system; sysopen -r -o cloexec -u 3 /dev/fd/0; print OPEN=$?; ' + zrefuse + source, 'pipe'),
            'sysopen-after': ('zsh', 'zmodload zsh/system; ' + zrefuse + 'sysopen -r -o cloexec -u 3 /dev/fd/0; print OPEN=$?; ' + source, 'pipe'),
            'sysopen-mark-through-copy': ('zsh', 'zmodload zsh/system; sysopen -r -u 3 /dev/fd/0; print OPEN=$?; . /dev/fd/3; print READ=$?; . /dev/stdin; print NEXT=$?', 'pipe'),
            'proc-self-fd': ('zsh', 'zmodload zsh/system; sysopen -r -u 3 /proc/self/fd/0; print OPEN=$?; ' + zrefuse + source, 'pipe'),
            'subshell': ('bash', '( . /dev/stdin; echo READ=$? ); ( . /dev/stdin; echo NEXT=$? )', 'pipe'),
            'raw-stdin': ('bash', refuse + shell + '; echo CHILD=$?', 'pipe'),
            'raw-fd3': ('bash', 'exec 3<&0; ' + refuse + " /usr/bin/bash -c 'bash -s <&3' </dev/null; echo CHILD=$?", 'pipe'),
            'raw-socket': ('bash', refuse + shell + '; echo CHILD=$?', 'socket'),
            'raw-tty': ('bash', refuse + shell + '; echo CHILD=$?', 'pty'),
            'raw-regular': ('bash', refuse + shell + '; echo CHILD=$?', 'file'),
            'multios': ('zsh', 'setopt MULTIOS; exec 3<&0; . /dev/stdin <&3 </dev/null; print READ=$?; ' + source, 'pipe'),
            'multios-short': ('zsh', 'setopt MULTIOS; exec 3<&0; . /dev/stdin <&3 </dev/null; print READ=$?; ' + source, 'pipe'),
            'pump': ('bash', f'{{ /usr/bin/dd if={q(str(path))} status=none; }} | {{ {refuse}{shell}; echo CHILD=$?; }}', 'null'),
            'coproc': ('bash', f'coproc C {{ /usr/bin/dd if={q(str(path))} status=none; sleep 2; }}; exec 3<&${{C[0]}}; {refuse.replace("/dev/stdin", "/dev/fd/3")}. /dev/fd/3; echo NEXT=$?', 'null'),
            'process-sub': ('bash', f'exec 3< <(/usr/bin/dd if={q(str(path))} status=none); . /dev/fd/3; echo READ=$?; . /dev/fd/3; echo NEXT=$?', 'null'),
            'different-file': ('bash', refuse + f'read -r v < {q(str(unrelated))}; printf "NEXT=%s V=%s\\n" "$?" "$v"', 'file'),
            'reopen-file': ('zsh', f'zmodload zsh/system; {zrefuse}sysopen -r -u 3 {q(str(path))}; print OPEN=$?; sysread -i 3 -s 1 v; print NEXT=$? FIRST=$v', 'file'),
            'zpty-write': ('zsh', f'zmodload zsh/zpty; zpty tag /usr/bin/bash -c \'read x; echo "GOT=$x"\'; zpty -w tag < {q(str(path))}; print BIG=$?; zpty -w tag hello; print SMALL=$?; zpty -r tag line "*GOT=hello*"; print -r -- "LINE=$line"', 'null'),
            'fifo-shared-ref': ('zsh', 'zmodload zsh/system; sysopen -r -u 3 /dev/fd/0; print OPEN=$?; ' + zrefuse + source, 'fifo'),
            'fifo-reopen': ('zsh', f'zmodload zsh/system; {zrefuse}sysopen -r -u 3 {q(str(path)+".fifo")}; print OPEN=$?; {source}', 'fifo'),
            'short': ('bash', 'exec 3<&0; read -r v; echo READ=$? V=$v; ' + source, 'pipe'),
            'short-child': ('bash', 'exec 3<&0; read -r v; echo READ=$? V=$v; /usr/bin/bash -s', 'pipe'),
            'continuations': ('bash', 'unused', 'script'),
            'heredoc': ('bash', 'unused', 'script'),
            'zero': ('bash', 'read -t .15 v < /dev/zero; echo READ=$?', 'deadline'),
            'zero-n': ('bash', 'read -t .15 -n 1 v < /dev/zero; echo READ=$?', 'deadline'),
            'zero-N': ('bash', 'read -t .15 -N 1 v < /dev/zero; echo READ=$?', 'deadline'),
            'select': ('bash', 'TMOUT=1; select x in a; do echo BODY; break; done < /dev/zero; echo SELECT=$?', 'deadline'),
        }
        exe_name, code, medium = aliases[name]
        if name.startswith('short'):
            path.write_bytes(b'hello\n' + canary)
        if name == 'multios-short':
            path.write_text('echo MULTIOS_WORKS\n')
        if name == 'heredoc':
            lead = b"printf 'BODY=%s\\n' <<'END'\n"
            # Print only the first line from stdin through a shell builtin, while
            # making the command's exit status and following command visible.
            lead = b"{ IFS= read -r h; printf 'BODY=%s\\n' \"$h\"; } <<'END'\nfirst\n"
            make(path, lead, b'\nEND\nprintf "AFTER\\n"\n')
        if name == 'continuations':
            part = b'\\\0' * (1 << 19)
            with path.open('wb') as f:
                f.write(b'read v; printf "READ=%s V=%s\\n" "$?" "$v"\n')
                for _ in range(2):
                    for _ in range((cap // 2) // len(part)):
                        f.write(part)
                    f.write(b'\\\n')
                f.write(b"printf 'CONT_TAIL\\n'\nprintf 'DONE\\n'\n")
        if medium == 'fifo' and label == 'base' and name == 'fifo-reopen':
            # Refuse/accept arm uses the same first input. After the first
            # writer closes, a later independent writer makes the second
            # path-open finish. Start it only after READ was printed.
            pass
        parent = sender = writer = None
        input_ = sp.DEVNULL
        if medium in {'file', 'script'}:
            input_ = path.open('rb')
        elif medium == 'pipe':
            writer = sp.Popen(['/usr/bin/dd', f'if={path}', 'status=none'], stdout=sp.PIPE, stderr=sp.DEVNULL)
            input_ = writer.stdout
        elif medium == 'socket':
            parent, sender = socket.socketpair()
            input_ = parent
        elif medium == 'pty':
            sender, parent = pty.openpty()
            tty.setraw(parent)
            input_ = parent
        elif medium == 'fifo':
            fifo = str(path) + '.fifo'
            os.mkfifo(fifo)
            fifo_hold = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
            input_ = open(fifo, 'rb', buffering=0)
            writer = sp.Popen(['/usr/bin/dd', f'if={path}', f'of={fifo}', 'status=none'], stderr=sp.DEVNULL)
        dest = Path(d) / 'stderr'
        start = time.monotonic()
        argv = [exe_name, '-s'] if medium == 'script' else [exe_name, '-c', code]
        if medium == 'pty':
            # The child only needs the exact canary, then exits while the
            # PTY remains live. Otherwise reading stdin awaits hangup.
            argv = [exe_name, '-c', refuse + "/usr/bin/bash -c 'read -r a; read -r b; printf \"TTY_LINE=%s\\n\" \"$b\"'; echo CHILD=$?"]
        with dest.open('w+b') as stderr:
            proc = sp.Popen(argv, executable=binary, stdin=input_, stdout=sp.PIPE, stderr=stderr, start_new_session=True, cwd=d)
            if hasattr(input_, 'close'):
                input_.close()
            if medium == 'pty':
                os.close(parent)
            if medium == 'fifo':
                os.close(fifo_hold)
            def feed():
                try:
                    with path.open('rb') as f:
                        if medium == 'socket':
                            with sender:
                                for block in iter(lambda: f.read(65536), b''):
                                    sender.sendall(block)
                                sender.shutdown(socket.SHUT_WR)
                        else:
                            for block in iter(lambda: f.read(65536), b''):
                                while block:
                                    block = block[os.write(sender, block):]
                except OSError:
                    pass
            if sender is not None:
                threading.Thread(target=feed, daemon=True).start()
            if medium == 'fifo' and label == 'base' and name == 'fifo-reopen':
                def next_writer():
                    writer.wait()
                    # First writer had EOF; second open may follow on the same
                    # already-open reader, so wait for the explicit READ line.
                    try:
                        with open(fifo, 'wb', buffering=0) as f:
                            f.write(b"printf 'NEW_WRITER\\n'\n")
                    except OSError:
                        pass
                # Baseline can time out at EOF/reopen. A dedicated second-stage
                # control checks the exact timing separately.
            try:
                stdout, _ = proc.communicate(timeout=2.5 if medium == 'deadline' else 18 if medium == 'pty' else 180)
                rc = proc.returncode
            except sp.TimeoutExpired:
                os.killpg(proc.pid, 9)
                stdout, _ = proc.communicate()
                rc = 'TIMEOUT'
            if medium == 'pty':
                os.close(sender)
            if writer:
                if writer.poll() is None:
                    writer.kill()
                writer.wait()
            size = stderr.seek(0, 2)
            stderr.seek(0)
            err = stderr.read(420)
        return f'{label} {name} rc={rc} elapsed={time.monotonic()-start:.2f} out={stdout[:550]!r} err_bytes={size} err={err!r}'

with ThreadPoolExecutor(max_workers=5) as pool:
    futures = [pool.submit(run, x) for x in chosen]
    for future in futures:
        print(future.result(), flush=True)
