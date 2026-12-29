import os
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as d:
    env = {k: v for k, v in os.environ.items() if k not in ('BASH_ENV','ENV','SHELLOPTS','BASHOPTS')}
    env['ZDOTDIR'] = d
    for label, binary in zip(('base', 'head'), sys.argv[1:]):
        binary = str(Path(binary).resolve())
        for dialect in ('bash', 'zsh'):
            for device in ('/dev/null', '/dev/zero'):
                option = '-t .15' if dialect == 'bash' else '-t0.15'
                code = f'read {option} v < {device}; printf "READ=%s\\n" "$?"'
                start = time.monotonic()
                p = sp.Popen([dialect, '-c', code], executable=binary, env=env, cwd=d, stdout=sp.PIPE, stderr=sp.PIPE, start_new_session=True)
                try:
                    out, err = p.communicate(timeout=2.5)
                    rc = p.returncode
                except sp.TimeoutExpired:
                    os.killpg(p.pid, 9)
                    out, err = p.communicate()
                    rc = 'TIMEOUT'
                print(f'{label} {dialect} {device} rc={rc} elapsed={time.monotonic()-start:.2f}s stdout={out!r} stderr={err!r}', flush=True)
