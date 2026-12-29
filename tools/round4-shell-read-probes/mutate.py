from pathlib import Path

root = Path('crates/pi-shell/src')


def change(name, old, new, want=1):
    path = root / name
    text = path.read_text()
    assert text.count(old) == want, (name, old, text.count(old))
    path.write_text(text.replace(old, new))


fd = 'bash/fd.rs'
probe = 'bash/vm/probe.rs'
io = 'bash/vm/builtins/io.rs'
frames = 'bash/vm/frames.rs'
reader = 'bash/vm/zle/reader.rs'
mut = 'crate::bash::fd::review_mutant'
change(fd, 'pub struct FdObj {', '''static REVIEW_REFUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn review_mutant(name: &str) -> bool {
    static MODE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    MODE.get_or_init(|| std::env::var("PI_SHELL_REVIEW_MUTANT").ok()).as_deref() == Some(name)
}

pub struct FdObj {''')
change(fd, '''\t\tself.0.too_long.store(true, Ordering::Relaxed);
\t\tlet _ = self.seek(crate::bash::fs::SeekFrom::End(0));''', '''        if review_mutant("drop-mark") { return; }
        if review_mutant("global-mark") { REVIEW_REFUSED.store(true, Ordering::Relaxed); }
\t\tself.0.too_long.store(true, Ordering::Relaxed);
        if !review_mutant("no-seek") {
\t\t    let _ = self.seek(crate::bash::fs::SeekFrom::End(0));
        }''')
change(fd, '\t\tself.0.too_long.load(Ordering::Relaxed)', '''        (review_mutant("global-mark") && REVIEW_REFUSED.load(Ordering::Relaxed))
            || self.0.too_long.load(Ordering::Relaxed)''')
change(fd, 'too_long: Arc::clone(&self.0.too_long),', '''too_long: if review_mutant("copy-mark") {
                Arc::new(std::sync::atomic::AtomicBool::new(self.input_too_long()))
            } else { Arc::clone(&self.0.too_long) },''')
change(fd, '''\t\tif self.input_too_long() {
\t\t\treturn Poll::Ready(Ok(0));
\t\t}
\t\tmatch self.0.state.lock().file()''', '''\t\tif self.input_too_long() && !review_mutant("pump-unchecked") {
\t\t\treturn Poll::Ready(Ok(0));
\t\t}
\t\tmatch self.0.state.lock().file()''')
change(probe, 'let squeeze = *bash_read && *delim != Some(0);', f'let squeeze = *bash_read && *delim != Some(0) && !{mut}("no-squeeze");')
change(probe, 'if reads >= READS_PER_TURN || bytes >= BYTES_PER_TURN {', f'if (reads >= READS_PER_TURN || bytes >= BYTES_PER_TURN) && !{mut}("no-yield") {{')
change(probe, '''if *bash_read
\t\t\t\t\t\t&& let Live::Timer(timer)''', f'''if *bash_read && !{mut}("no-deadline")
\t\t\t\t\t\t&& let Live::Timer(timer)''')
change(probe, '''\t\t\t\tif input.len() > INPUT_MAX {
\t\t\t\t\tdrop(std::mem::take(input));''', f'''\t\t\t\tif input.len() > INPUT_MAX {{
                    if {mut}("truncate-input") {{
                        input.truncate(INPUT_MAX);
                        break ProbeResult::Input {{ data: std::mem::take(input).into(), eof: true, timed_out: false }};
                    }}
\t\t\t\t\tdrop(std::mem::take(input));''')
change(io, '''\t\tif c != 0 {
\t\t\tself.start(c, false, cs);''', f'''\t\tif c != 0 || {mut}("keep-nuls") {{
\t\t\tself.start(c, false, cs);''')
change(io, 'Ended::Complete => 0,', f'Ended::Complete if {mut}("bad-in-limit-read") => return done(1),\n            Ended::Complete => 0,')
change(reader, 'ProbeResult::Input { data, .. } if !data.is_empty() => Line::Text(data),', f'''ProbeResult::Input {{ .. }} if {mut}("bad-short-prompt") => Line::Eof,
            ProbeResult::Input {{ data, .. }} if !data.is_empty() => Line::Text(data),''')
change(reader, '''\t\t\tProbeResult::Bytes(Err(_)) => {
\t\t\t\tk.diag''', f'''            ProbeResult::Bytes(Err(_)) if {mut}("quiet-refused-prompt") => Line::Eof,
\t\t\tProbeResult::Bytes(Err(_)) => {{
\t\t\t\tk.diag''')
change('bash/vm/exec.rs', '''\t\tif let ProbeResult::Bytes(Err(message)) = &answer {
\t\t\tlet msg = message.to_str_lossy()''', f'''        if {mut}("quiet-refused-script") {{ return None; }}
\t\tif let ProbeResult::Bytes(Err(message)) = &answer {{
\t\t\tlet msg = message.to_str_lossy()''')
change('bash/vm/builtins/zsh_mod_zpty.rs', '''\t\t\tanswer => {
\t\t\t\tif let ProbeResult::Bytes(Err(message))''', f'''            ProbeResult::Bytes(Err(_)) if {mut}("false-zpty-success") => return done(0),
\t\t\tanswer => {{
\t\t\t\tif let ProbeResult::Bytes(Err(message))''')
change('bash/vm/command.rs', '''\tif h.origin() == FdOrigin::Closed {
\t\tStdioSpec::Closed''', f'''    if !output && h.input_too_long() && {mut}("block-native") {{ return StdioSpec::Null; }}
\tif h.origin() == FdOrigin::Closed {{
\t\tStdioSpec::Closed''')
change(io, '''\t\tif taken > probe::INPUT_MAX {
\t\t\treturn Ok((st.finish(), Ended::TooLong));''', f'''\t\tif taken > probe::INPUT_MAX {{
            if {mut}("mark-continuations") {{ ctx.vp.fds.handle(fd).mark_input_too_long(); }}
\t\t\treturn Ok((st.finish(), Ended::TooLong));''')
change('shell.rs', '''\tcancel.cancel();
\tlet ended = time::timeout(CANCEL_RUN_GRACE, &mut *task).await.ok();''', f'''    if !{mut}("drop-cancel") {{ cancel.cancel(); }}
\tlet ended = time::timeout(CANCEL_RUN_GRACE, &mut *task).await.ok();''')
change('bash/vm/builtins/mapfile.rs', '''\tif too_long {
\t\tctx.usage''', f'''    if too_long && {mut}("false-mapfile-success") {{ return done(0); }}
\tif too_long {{
\t\tctx.usage''')
change('bash/vm/builtins/io.rs', '''\t\t\tEnded::TooLong => {
\t\t\t\tctx.usage''', f'''            Ended::TooLong if {mut}("quiet-read-limit") => return done(1),
\t\t\tEnded::TooLong => {{
\t\t\t\tctx.usage''')
