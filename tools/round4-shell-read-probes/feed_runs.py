from pathlib import Path
import subprocess as sp
import json
import os

root = Path(__file__).parent
meta = json.loads((root/'feed-binaries.json').read_text())
exe = meta['rust-suites']['pi-shell']['binary-path']
for case, mode in (
    ('bash::fd::round4_feed::refused_read_stops_before_queued_host_feed', ''),
    ('bash::fd::round4_feed::refused_read_stops_before_queued_host_feed', 'ROUND4_SKIP_FEED_GUARD'),
    ('shell::tests::read_runaway::a_cancel_ends_cat_and_head_of_an_always_ready_stdin', 'ROUND4_PREMATURE_EXTRA_EOF'),
):
    env = os.environ.copy()
    if mode:
        env[mode] = '1'
    p = sp.run(['timeout', '-k', '5s', '70s', exe, '--exact', case, '--nocapture'], cwd=root/'src/crates/pi-shell', env=env, stdout=sp.PIPE, stderr=sp.STDOUT)
    print(f'{mode or "control off"} {case} rc={p.returncode}\n{p.stdout.decode(errors="replace")}', flush=True)
