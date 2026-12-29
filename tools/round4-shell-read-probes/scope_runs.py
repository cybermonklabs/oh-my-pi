from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import subprocess as sp

root = Path(__file__).parent
variants = json.loads((root/'scope-binaries.json').read_text())['rust-suites']
spec = [
    ('pi-shell::round4_scope', 'same_process_independent_sessions', ''),
    ('pi-shell::round4_scope', 'same_process_independent_sessions', 'global-mark'),
    ('pi-shell::round4_scope', 'same_input_after_restore', ''),
    ('pi-shell::round4_scope', 'embedded_utility_reads_native_pipe', ''),
]
for test in ('a_cancel_ends_cat_and_head_of_an_always_ready_file', 'a_cancel_ends_cat_and_head_of_an_always_ready_stdin', 'timeout_ends_cat_and_head_of_an_always_ready_file'):
    spec.append(('pi-shell', 'shell::tests::read_runaway::'+test, 'drop-extra-cancel'))


def go(entry):
    binary, test, mutant = entry
    env = dict(os.environ, PI_SHELL_REVIEW_MUTANT=mutant)
    path = next(r['binary-path'] for r in variants.values() if r['binary-id'] == binary)
    p = sp.run(['timeout','-k','5s','75s',path,'--exact',test,'--nocapture'], env=env, stdout=sp.PIPE, stderr=sp.STDOUT, cwd=root/'src/crates/pi-shell')
    log = root / f'scope-{mutant or "off"}-{test.split("::")[-1]}.log'
    log.write_bytes(p.stdout)
    return f'{mutant or "off"} {test} rc={p.returncode} {p.stdout.decode(errors="replace")[-1900:]}'


with ThreadPoolExecutor(max_workers=6) as pool:
    for task in as_completed([pool.submit(go, entry) for entry in spec]):
        print(task.result(), flush=True)
