use pi_shell::{
    bash::{Engine, Script},
    testkit::{FakeHost, Fault, Outcome, run_script},
};

fn log(name: &str, outcome: &Outcome) {
    println!(
        "{name}: rc={} snapshots={} stdout={:?} stderr={:?}",
        outcome.status,
        outcome.snapshots,
        String::from_utf8_lossy(&outcome.stdout),
        String::from_utf8_lossy(&outcome.stderr),
    );
}

fn oversized_comment() -> Vec<u8> {
    let mut input = vec![b'x'; (256 << 20) + 2];
    input[0] = b'#';
    input.extend_from_slice(b" ; printf 'SNAPSHOT_CANARY\\n'\n");
    input
}

#[test]
fn same_process_independent_sessions() {
    let data = oversized_comment();
    let first = run_script(
        FakeHost::new().with_stdin(&data),
        b". /dev/stdin; echo REFUSE=$?; . /dev/stdin; echo NEXT=$?",
        &[],
        Fault::None,
    );
    log("first session", &first);
    assert_eq!(first.stdout.as_slice(), b"REFUSE=1\nNEXT=0\n");
    let second = run_script(
        FakeHost::new().with_stdin(b"independent\n"),
        b"read -r v; echo READ=$? V=$v",
        &[],
        Fault::None,
    );
    log("second session", &second);
    assert_eq!(second.stdout.as_slice(), b"READ=0 V=independent\n");
}

#[test]
fn same_input_after_restore() {
    let data = oversized_comment();
    let cmd = b". /dev/stdin; echo REFUSE=$?; :; :; :; :; :; :; :; :; :; :; . /dev/stdin; echo NEXT=$?";
    let before = run_script(FakeHost::new().with_stdin(&data), cmd, &[], Fault::None);
    let after = run_script(
        FakeHost::new().with_stdin(&data), cmd, &[], Fault::Snapshot { every: 3 },
    );
    println!("engine build id={:02x?}", Engine::build_id());
    log("uninterrupted", &before);
    log("restored", &after);
    assert!(after.snapshots > 0, "UNKNOWN: no snapshots");
    assert_eq!(after.stdout, before.stdout);
}

#[cfg(unix)]
#[test]
fn embedded_utility_reads_native_pipe() {
    use std::{ffi::CString, fs, io::Write as _, os::unix::ffi::OsStrExt as _};
    use pi_shell::{ShellExecuteOptions, cancel::CancelToken, execute_shell};

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("source");
    let fifo = CString::new(path.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let feeder = std::thread::spawn(move || {
        let mut f = fs::OpenOptions::new().write(true).open(path).unwrap();
        let data = oversized_comment();
        let _ = f.write_all(&data);
    });
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let output = rt.block_on(async {
        let (tx, rx) = flume::unbounded();
        let run = execute_shell(
            ShellExecuteOptions {
                cwd: Some(dir.path().to_str().unwrap().into()),
                command: "exec 3<source; . /dev/fd/3; echo REFUSE=$?; PATH=/definitely-missing cat <&3; echo CAT=$?".into(),
                ..Default::default()
            },
            Some(tx),
            CancelToken::default(),
        ).await.unwrap();
        let mut out = String::new();
        while let Ok(chunk) = rx.recv_async().await {
            out.push_str(&chunk);
        }
        println!("embedded rc={:?} output={out:?}", run.exit_code);
        out
    });
    feeder.join().unwrap();
    assert!(!output.contains("SNAPSHOT_CANARY"), "utility received the refused tail");
}
