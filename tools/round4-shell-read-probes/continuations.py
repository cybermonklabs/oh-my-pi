from pathlib import Path
import os
import subprocess as sp
import sys
import tempfile
import time

binary = str(Path(sys.argv[1]).resolve())
label = sys.argv[2]
with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as directory:
    path = Path(directory) / 'continued-input'
    chunk = b'\\\0' * (1 << 19)
    cap = 256 << 20
    for label_row, sizes in [('8+8MiB', (8 << 20, 8 << 20)), ('16+16MiB', (16 << 20, 16 << 20)), ('cross-limit', (32 << 10, cap - (16 << 10)))]:
        with path.open('wb') as out:
            out.write(b'read v; printf "READ=%s V=%s\\n" "$?" "$v"\n')
            for length in sizes:
                for _ in range(length // len(chunk)):
                    out.write(chunk)
                out.write(chunk[:length % len(chunk)])
                out.write(b'\\\n')
            out.write(b"printf 'CONTINUATION_CANARY\\n'\nprintf 'DONE\\n'\n")
        start = time.monotonic()
        with path.open('rb') as inp:
            child = sp.Popen([binary, '-s'], cwd=directory, stdin=inp, stdout=sp.PIPE, stderr=sp.PIPE, start_new_session=True)
            try:
                stdout, stderr = child.communicate(timeout=50)
                status = child.returncode
            except sp.TimeoutExpired:
                os.killpg(child.pid, 9)
                stdout, stderr = child.communicate()
                status = 'TIMEOUT'
        print(f'{label} {label_row} rc={status} elapsed={time.monotonic()-start:.2f} stdout={stdout!r} stderr={stderr[:300]!r}', flush=True)
