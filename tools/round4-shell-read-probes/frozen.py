from pathlib import Path
import os
import subprocess as sp
import sys
import tempfile

cmd = '/bin/true; sleep 30 | cat & kill -KILL %1; /bin/true; wait; echo "w=$?"; jobs; echo end'
expected = b'w=0\n[1]+  Killed                     sleep 30 | cat\nend\n'
with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as d:
    path = Path(d) / 'row.sh'
    path.write_text(cmd)
    for role, binary in zip(('base','head'), sys.argv[1:]):
        binary = str(Path(binary).resolve())
        for args in (['-c', cmd], [str(path)]):
            failures = []
            for _ in range(12):
                p = sp.Popen([binary, *args], stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE, cwd=d, start_new_session=True)
                try:
                    out, err = p.communicate(timeout=8)
                except sp.TimeoutExpired:
                    os.killpg(p.pid, 9)
                    out, err = p.communicate()
                if (p.returncode, out, err) != (0, expected, b''):
                    failures.append((p.returncode, out, err))
            print(f'{role} {"-c" if args[0] == "-c" else "file"} {12-len(failures)} pass {len(failures)} fail first_failure={failures[:1]!r}', flush=True)
