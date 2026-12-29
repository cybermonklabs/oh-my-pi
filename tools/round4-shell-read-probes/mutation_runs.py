from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import os
import re
import subprocess as sp

root = Path(__file__).parent
metadata = json.loads((root / 'mutants-binaries.json').read_text())
binaries = metadata['rust-suites']
pick = lambda suffix: next(x for x in binaries.values() if x['binary-id'] == 'pi-shell' + suffix)
lib, inp, deadline = pick(''), pick('::process_input_limit'), pick('::process_read_deadline')

# The test files are unchanged, and each invocation starts a fresh process.
# Run the normal committed assertions against these alternative paths.
spec = [
    (inp, 'a_script_line_past_the_limit_runs_nothing_after_it', 'quiet-refused-script'),
    (inp, 'a_zpty_write_past_the_limit_fails_and_a_small_one_still_works', 'false-zpty-success'),
    (inp, 'a_zpty_write_past_the_limit_fails_and_a_small_one_still_works', 'zpty-drop-small-write'),
    (inp, 'a_capped_read_leaves_nothing_for_the_script_to_run', 'drop-mark'),
    (inp, 'a_read_inside_the_limit_still_feeds_the_script', 'bad-in-limit-read'),
    (inp, 'a_duplicate_of_a_refused_input_is_refused_too', 'copy-mark'),
    (inp, 'a_duplicate_of_a_refused_input_is_refused_too', 'drop-mark'),
    (inp, 'a_native_child_does_not_get_the_refused_tail', 'no-seek'),
    (inp, 'a_refused_line_at_a_prompt_is_reported', 'quiet-refused-prompt'),
    (inp, 'a_short_line_at_a_prompt_still_runs', 'bad-short-prompt'),
    (inp, 'a_duplicate_taken_before_the_limit_is_refused_on_a_pipe', 'copy-mark'),
    (deadline, 'read_t_of_an_endless_input_ends_at_its_deadline_with_flat_memory', 'no-deadline'),
]
for row, mutation in [
    ('read_t_ends_at_its_deadline_on_an_always_ready_fd', 'no-deadline'),
    ('read_t_in_a_loop_ends_each_time', 'no-deadline'),
    ('a_cancel_ends_a_read_of_an_always_ready_fd', 'no-yield'),
    ('a_cancel_ends_mapfile_of_an_always_ready_fd', 'no-yield'),
    ('a_cancel_ends_cat_and_head_of_an_always_ready_file', 'drop-cancel'),
    ('a_cancel_ends_cat_and_head_of_an_always_ready_stdin', 'drop-cancel'),
    ('timeout_ends_cat_and_head_of_an_always_ready_file', 'drop-cancel'),
    ('read_drops_nuls', 'keep-nuls'),
    ('read_drops_nuls', 'no-squeeze'),
    ('nuls_read_as_one_line_hold_no_memory', 'no-squeeze'),
    ('read_of_a_line_past_the_limit_fails', 'quiet-read-limit'),
    ('whole_input_reads_past_the_limit_fail', 'false-mapfile-success'),
    ('mapfile_of_an_endless_fd_fails_at_the_limit', 'truncate-input'),
    ('a_cancel_ends_a_read_of_an_always_ready_fd_and_its_growth', 'no-yield'),
]:
    spec.append((lib, 'shell::tests::read_runaway::' + row, mutation))


def run(item):
    binmeta, test, mutation = item
    executable = binmeta['binary-path']
    tmp = root / 'mutation-tmp'
    tmp.mkdir(exist_ok=True)
    env = dict(os.environ, PI_SHELL_REVIEW_MUTANT=mutation, TMPDIR=str(tmp))
    try:
        p = sp.run(['timeout', '-k', '5s', '350s', executable, '--exact', test, '--nocapture'], stdout=sp.PIPE, stderr=sp.STDOUT, env=env, cwd=root/'src/crates/pi-shell')
        out = p.stdout.decode(errors='backslashreplace')
    except OSError as ex:
        return f'UNKNOWN {mutation} {test} {ex}'
    name = test.split('::')[-1]
    (root / f'mutant-{mutation}-{name}.log').write_text(out)
    summary = next((line for line in out.splitlines() if line.startswith('test result:')), '')
    executed = 'running 1 test' in out and bool(summary)
    state = 'PASS' if executed and p.returncode == 0 else 'FAIL' if executed and p.returncode == 101 else 'UNKNOWN'
    return f'{state} {mutation} {test} rc={p.returncode} {summary}'


with ThreadPoolExecutor(max_workers=8) as pool:
    futures = [pool.submit(run, item) for item in spec]
    from concurrent.futures import as_completed
    for future in as_completed(futures):
        print(future.result(), flush=True)
