//! Where an external command's standard streams go under redirections,
//! measured against Bash 5.2.21 and 5.3.0 running each script with `bash -c`
//! (the bash tool runs a command string). Each script runs through
//! [`Shell::run`] in a fresh directory.

#![cfg(unix)]

use std::fmt::Write as _;

use super::*;

/// One script and what Bash leaves behind.
struct Row {
	script: &'static str,
	/// FIFOs to create before the run.
	fifos:  &'static [&'static str],
	/// Everything the run writes, with each `NAME: line N: ` prefix removed.
	output: &'static str,
	status: i32,
	/// Files and their contents (prefixes removed); `None`: must not exist.
	files:  &'static [(&'static str, Option<&'static str>)],
}

/// Removes the `NAME: line N: ` prefix Bash and the shell put on their own
/// diagnostics, whose `NAME` differs between them.
fn strip_prefixes(text: &str) -> String {
	text
		.split_inclusive('\n')
		.map(|line| {
			let Some(at) = line.find(": line ") else {
				return line;
			};
			let rest = &line[at + ": line ".len()..];
			let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
			match rest[digits..].strip_prefix(": ") {
				Some(body) if digits > 0 && !line[..at].contains(' ') => body,
				_ => line,
			}
		})
		.collect()
}

async fn check(rows: &[Row]) {
	let mut failures = Vec::new();
	for row in rows {
		let dir = tempfile::tempdir().expect("temp dir");
		for fifo in row.fifos {
			let path =
				std::ffi::CString::new(dir.path().join(fifo).into_os_string().into_encoded_bytes())
					.expect("path");
			// SAFETY: `path` is a NUL-terminated string that outlives the call.
			assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0, "mkfifo {fifo}");
		}
		let (tx, rx) = flume::unbounded::<String>();
		let result = Shell::new(None)
			.run(
				ShellRunOptions {
					command: row.script.to_owned(),
					cwd: Some(dir.path().to_string_lossy().into_owned()),
					..Default::default()
				},
				Some(tx),
				CancelToken::new(Some(10_000)),
			)
			.await
			.expect("run");
		let output = strip_prefixes(&rx.drain().collect::<String>());
		let mut got =
			format!("status {:?} timed_out {}\n{output}", result.exit_code, result.timed_out);
		let mut want = format!("status {:?} timed_out false\n{}", Some(row.status), row.output);
		for (name, contents) in row.files {
			let read = std::fs::read_to_string(dir.path().join(name)).ok();
			let _ = writeln!(got, "-- {name}: {:?}", read.as_deref().map(strip_prefixes));
			let _ = writeln!(want, "-- {name}: {:?}", contents.map(str::to_owned));
		}
		if got != want {
			failures.push(format!("`{}`\n  want: {want:?}\n  got:  {got:?}", row.script));
		}
	}
	assert!(
		failures.is_empty(),
		"{} of {} rows differ from Bash:\n{}",
		failures.len(),
		rows.len(),
		failures.join("\n")
	);
}

/// An external command gets a standard descriptor the script closed, or any
/// other descriptor it closed, closed, as in Bash, not the null device: a
/// write to it fails.
///
/// Each row turns the command's status into a word of its own, because the
/// message and the status of a failed write belong to whichever shell
/// `/bin/sh` is (dash gives 2 for a closed stderr, Bash gives 1); what the
/// rows pin is the contract both report: the write fails, the command says
/// so, and the text never reaches the host's own stream or a file.
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_descriptor_stays_closed_in_an_external_command() {
	check(&[
		Row {
			script: "/bin/sh -c 'echo LEAKED >&2' 2>&-; if [ $? -ne 0 ]; then echo closed; fi",
			fifos:  &[],
			output: "closed\n",
			status: 0,
			files:  &[],
		},
		Row {
			script: "/bin/sh -c 'echo LEAKED' >&- 2>e; if [ $? -ne 0 ]; then echo closed; fi; if [ \
			         -s e ]; then echo diagnosed; fi; if grep -q LEAKED e; then echo leaked; fi",
			fifos:  &[],
			output: "closed\ndiagnosed\n",
			status: 0,
			files:  &[],
		},
		Row {
			script: "{ /bin/sh -c 'echo X >&5' 5>&- 2>e; if [ $? -ne 0 ]; then echo closed; fi; } 5>f",
			fifos:  &[],
			output: "closed\n",
			status: 0,
			files:  &[("f", Some(""))],
		},
		// A background command whose FIFO open its own process makes.
		Row {
			script: "/bin/sh -c 'echo LEAKED >&2; if [ $? -ne 0 ]; then echo closed; fi' 2>&- >f & \
			         /bin/cat f; wait $!; echo s=$?",
			fifos:  &["f"],
			output: "closed\ns=0\n",
			status: 0,
			files:  &[],
		},
	])
	.await;
}

/// A text file the kernel refuses with `ENOEXEC` runs as a script, and its
/// commands still find the descriptor the caller closed closed.
///
/// This is where the shell leaves Bash on purpose. Bash 5.2.21 and 5.3.0
/// both recover by starting a shell on the file, and the `open` of the file
/// lands on the lowest free descriptor — descriptor 2 when the caller wrote
/// `2>&-`. Bash leaves it there, so the script's own commands are handed a
/// readable descriptor onto the script's text (`readlink /proc/self/fd/2`
/// in the child names the script). The shell reads the file through the
/// host instead and has no such descriptor, so the slot stays closed, which
/// is what the caller asked for and what every other closed-descriptor row
/// gets. The visible difference is small and in the caller's favour: a
/// failing write to descriptor 2 inside such a script ends the command with
/// the status its shell gives a failed `dup` (2 in dash) instead of the
/// status it gives a failed `write` (1).
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_descriptor_stays_closed_in_a_script_the_kernel_refused() {
	check(&[Row {
		script: "printf '%s\\n' \"/bin/sh -c 'exec 9>&2'\" 'if [ $? -ne 0 ]; then echo fd2-closed; \
		         else echo fd2-open; fi' > sc; chmod +x sc; ./sc 2>&- > out",
		fifos:  &[],
		output: "",
		status: 0,
		files:  &[("out", Some("fd2-closed\n"))],
	}])
	.await;
}

/// A command whose redirection open waits (a FIFO: the process applies its
/// redirections itself) gets the host process's descriptors that have no
/// close-on-exec, as bash's children and this shell's other spawns do: a
/// make jobserver's pipe the host inherited reaches `make > out 9> fifo &`
/// as it reaches `make`. And `/dev/fd/N` naming such a host descriptor, which
/// is no descriptor of the script, fails as `3<&N` does, in its place after
/// the FIFO open: the process never takes the host's object through it, and
/// the FIFO's reader (`cat fifo2`) gets end of file.
///
/// Each part's command writes to a FIFO of its own. In a process whose other
/// threads fork, the last close of part one's reader can come after part
/// one's `cat` has closed it, close-on-exec or not: a process another thread
/// forked holds a copy until its exec, and a thread with a reference to it
/// for a moment (a fork, or a listing of `/proc/self/fd`, under way) closes
/// it last when that thread runs again. Part two's `> fifo` would open
/// against that reader, and part two's `cat fifo` would then wait for a
/// writer until the token (CI run 52454695456). The rows
/// [`a_reader_that_outlives_part_ones_cat_does_not_reach_part_two_of_the_dev_fd_test`]
/// and [`a_reader_that_outlives_part_ones_cat_does_not_reach_part_two_when_its_cat_opens_first`]
/// check that part two opens no FIFO of part one.
///
/// Which process or thread holds part one's reader past its `cat` is not
/// known. A test plant read the holders at once after `after-cat` (runs
/// `loop-20261230T102033Z-b3ead4a5-{m2a,m2b,t1la,t1lb}` of commit b3ead4a5,
/// 1260 legs). This test failed in 36 legs, each with part one's reader
/// still open at part two's open of `fifo`. The plant named a read end of
/// `fifo` in 0 of the 36. In 17 a spawn thread of this process was in
/// `clone` (a fork under way); in 16 a FIFO-open helper of pi-vfs waited in
/// `openat`, its path not read; in 30 the only descriptor of `fifo` it saw
/// was the `O_PATH` pin. Its control, a reader the test kept 3 ms past
/// `after-cat`, was named in 280 of 1260 legs. No instrument here can see a
/// reference the kernel holds outside every descriptor table (the table a
/// fork copies before its child is listed, or the file of an open under
/// way), the system call of a thread that runs, or the descriptors of a
/// process whose `/proc/<pid>/fd` it cannot read: there the holder is
/// UNKNOWN.
///
/// A failed check prints what the run did: the first command's own
/// descriptors with their targets (`ls -l /proc/$$/fd`), and the record of
/// the FIFOs ([`fifo_watch`]), with the marks `after-cat` and `after-wait`
/// that the script leaves where part one's `cat` and `wait` returned.
#[tokio::test(flavor = "multi_thread")]
async fn a_deferred_command_keeps_the_hosts_inherited_fds_but_takes_none_by_dev_fd() {
	let skips = dev_fd_run(None, false).await;
	assert!(skips.is_empty(), "the run without a row checks all, but: {skips:?}");
}

/// Part two of
/// [`a_deferred_command_keeps_the_hosts_inherited_fds_but_takes_none_by_dev_fd`]
/// opens no FIFO of part one, also while a reader of part one's FIFO
/// outlives part one's `cat fifo`. Here the reader is one the test opens
/// once part one's command has opened the FIFO (`opened`), and keeps until
/// the run ends; part one's command waits for it (`held`) before it ends.
/// This row runs part two as the test does: its command (the writer)
/// starts, then its `cat` (the reader) opens. So with part two on part
/// one's FIFO, the writer opens against the reader the test keeps, and is
/// gone before `cat` opens, which then waits for a writer until the token,
/// as in CI run 52454695456.
///
/// The verdict is the record of the run's directory (inotify, in the
/// kernel's order), then the run's end: an open of `fifo` after
/// `after-wait` is part two on part one's FIFO, and fails the row on every
/// schedule. Part one's reader must have had end of file before part two
/// (the last close of part one's writer before `after-cat`). A record that
/// is short (a read of its queue failed:
/// [`a_failed_read_of_the_dev_fd_record_reads_unknown_never_a_pass`]), that
/// lost events, that ends early (its watch was removed:
/// [`a_record_whose_watch_was_removed_reads_unknown_never_a_pass`]), that is
/// empty (the watch did not start, or its thread died:
/// [`a_dead_event_thread_of_the_dev_fd_record_reads_unknown_never_a_pass`]),
/// that has no `after-cat` or `after-wait`, or no open of part two's FIFO
/// after `after-wait`, cannot tell: the row panics with `UNKNOWN`. A whole
/// record of the whole run (`after-cat` and `after-wait`) with no open of a
/// FIFO, though part one opens `fifo` on every run, comes from an inotify
/// that reports no FIFO open (gVisor's): there the row checks the run's end
/// only, prints `UNKNOWN` and returns (a skip), and a run that timed out or
/// ended wrong panics with `UNKNOWN`
/// ([`a_run_that_timed_out_without_fifo_opens_reads_unknown_never_a_skip`]).
/// A record with any open of part one's FIFO by part two fails
/// ([`a_record_with_part_twos_open_of_part_ones_fifo_fails_never_a_skip`]).
/// Off Linux there is no record, and no row.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn a_reader_that_outlives_part_ones_cat_does_not_reach_part_two_of_the_dev_fd_test() {
	dev_fd_row(Schedule::WriterFirst).await;
}

/// [`a_reader_that_outlives_part_ones_cat_does_not_reach_part_two_of_the_dev_fd_test`],
/// with part two's `cat` started first: its writer starts only once a
/// thread of this process waits in the open of part two's FIFO (the test
/// reads `/proc/self/task/<tid>/syscall` and makes `late`). With part two
/// on part one's FIFO, the writer then opens against `cat` and the reader
/// the test keeps, and `cat` gets end of file: the run ends as it should,
/// so only the record shows that part two opened part one's FIFO. Where no
/// thread's system call can be read, `late` comes 500 ms after `after-wait`,
/// and the row says that it did not see the order: it prints `UNKNOWN: the
/// order of part two's opens was not seen` (a skip), also where its checks
/// pass ([`the_reader_first_row_says_when_it_did_not_see_its_order`]).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn a_reader_that_outlives_part_ones_cat_does_not_reach_part_two_when_its_cat_opens_first() {
	dev_fd_row(Schedule::ReaderFirst).await;
}

/// [`a_reader_that_outlives_part_ones_cat_does_not_reach_part_two_when_its_cat_opens_first`]
/// says when it did not see the order of part two's opens. Here the test
/// takes the way of a kernel without `/proc/thread-self/syscall` (`late`
/// 500 ms after `after-wait`) on every kernel: what the run could not check
/// must name it, also where every check passes. The row prints nothing, and
/// fails where that way is taken in silence. Where the inotify reports no
/// FIFO open, the run checks its end only, and this row checks that note.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn the_reader_first_row_says_when_it_did_not_see_its_order() {
	let skips = dev_fd_run(Some(Schedule::ReaderFirst), true).await;
	let note = format!("UNKNOWN: {}", fifo_watch::NOT_SEEN);
	assert!(
		skips.iter().any(|skip| skip.starts_with(&note)),
		"the row did not see the order of part two's opens, and did not say so: {skips:?}"
	);
}

/// [`dev_fd_run`] of a row, with part two's opens in the order `stray`:
/// what it could not check, if anything, on one line (a skip, as
/// rust-test.sh and sami-checks read it).
#[cfg(target_os = "linux")]
async fn dev_fd_row(stray: Schedule) {
	let skips = dev_fd_run(Some(stray), false).await;
	if !skips.is_empty() {
		println!("{}", skips.join("; "));
	}
}

/// A row's record whose read fails reads `UNKNOWN`, never a pass. The
/// reader here stands in for `read(2)` of the inotify queue: it serves the
/// record of a run as the kernel does (whole events, at most a buffer's
/// length a read), with a fault on one read. The record has 878 or 879
/// events of 32 bytes: part one, `after-cat`, `after-wait`, part two's
/// opens of `fifo2`, 288 files made in the directory, and, in some cases,
/// part two's open of `fifo`, which then comes in the second read. A read
/// that fails (`EIO`, on the first or the second read), a read that ends
/// inside an event, a watch that did not start (`EMFILE`: no event), and
/// gVisor's record of a run that ended before `after-wait` must read
/// `UNKNOWN`, and must not read as an inotify that reports no FIFO open
/// (the rows' skip). The controls: the record read whole fails on the open
/// of `fifo` and passes without it; a read that `EINTR` stopped is made
/// again; and gVisor's record of the whole run (no FIFO open) still reads
/// as an inotify that reports no FIFO open. At 770b3d26 and 39c0b4ec a
/// failed read ended the record as an empty queue does, and its verdict
/// passed; at 67b368aa a record with no event read as gVisor's, and at
/// 69ec6d7d one without `after-wait` did.
#[cfg(target_os = "linux")]
#[test]
fn a_failed_read_of_the_dev_fd_record_reads_unknown_never_a_pass() {
	const SHORT: &str = "UNKNOWN: the record is short: a read of its inotify queue failed";
	const OPENED: &str = "part two opened part one's FIFO";
	// Part two opens `fifo`; the read that faults, and how; what the
	// verdict starts with (`None`: a pass).
	let cases = [
		(true, None, Some(OPENED)),
		(false, None, None),
		(true, Some((2, Fault::Errno(libc::EIO))), Some(SHORT)),
		(false, Some((2, Fault::Errno(libc::EIO))), Some(SHORT)),
		(true, Some((1, Fault::Errno(libc::EIO))), Some(SHORT)),
		(true, Some((2, Fault::Errno(libc::EINTR))), Some(OPENED)),
		(true, Some((2, Fault::Cut)), Some(SHORT)),
	];
	let mut wrong: Vec<String> = Vec::new();
	for (forbidden, fault, want) in cases {
		let (record, events) = read_record(dev_fd_record(forbidden, true), fault);
		let case = format!("part two opens fifo: {forbidden}, fault {fault:?}");
		wrong.extend(record_wrong(&case, &record, &events, want, false));
	}
	// A watch that did not start (as when the user's inotify instances run
	// out) has no event: it tells nothing of the kernel.
	let stop = std::sync::atomic::AtomicBool::new(true);
	let none = |_: &std::os::fd::OwnedFd, _: &mut [u8]| -> std::io::Result<usize> { Ok(0) };
	let no_watch = Err(std::io::Error::from_raw_os_error(libc::EMFILE));
	let (record, events) = fifo_watch::events(no_watch, &[], &stop, std::time::Instant::now(), none);
	wrong.extend(record_wrong("no watch (EMFILE)", &record, &events, Some("UNKNOWN"), false));
	// gVisor's record of a run that ended before `after-wait` does not show
	// the run.
	let mut cut = dev_fd_record(false, false);
	let wait = inotify_event("after-wait", libc::IN_CREATE);
	cut.truncate(cut.iter().position(|e| *e == wait).expect("after-wait"));
	let (record, events) = read_record(cut, None);
	let want = Some("UNKNOWN: the record has no after-cat or no after-wait");
	wrong.extend(record_wrong("gVisor's, no after-wait", &record, &events, want, false));
	// gVisor's record: whole, with `after-cat` and `after-wait`, and no
	// FIFO open.
	let (record, events) = read_record(dev_fd_record(false, false), None);
	let want = Some("part one's reader had no end of file");
	wrong.extend(record_wrong("gVisor's record", &record, &events, want, true));
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// A row's record whose event thread died reads `UNKNOWN`, never a pass.
/// The thread here dies at its first read (it unwinds as a panic does, but
/// prints nothing), so [`fifo_watch::Watch::finish`] has no event: that
/// record must not read as an inotify that reports no FIFO open (the rows'
/// skip), and its verdict must be `UNKNOWN`. The control: the same watch,
/// with a thread that reads the record of a run served as the kernel serves
/// it, has the whole record, and its verdict fails on part two's open of
/// `fifo`. At 67b368aa a dead thread's record read as gVisor's.
#[cfg(target_os = "linux")]
#[test]
fn a_dead_event_thread_of_the_dev_fd_record_reads_unknown_never_a_pass() {
	let dir = tempfile::tempdir().expect("temp dir");
	let dies = |_: &std::os::fd::OwnedFd, _: &mut [u8]| -> std::io::Result<usize> {
		std::panic::resume_unwind(Box::new("the event thread dies"))
	};
	let (_, rx) = flume::unbounded::<String>();
	let (_, record, events) = fifo_watch::Watch::start_reading(dir.path(), &[], rx, dies).finish();
	let mut wrong: Vec<String> =
		record_wrong("a dead event thread", &record, &events, Some("UNKNOWN"), false)
			.into_iter()
			.collect();
	if !record.contains("UNKNOWN: the event thread panicked") {
		wrong.push(format!("a dead event thread: the record does not say so\n{record}"));
	}
	let (_, rx) = flume::unbounded::<String>();
	let lives = serve(dev_fd_record(true, true), None);
	let (_, record, events) = fifo_watch::Watch::start_reading(dir.path(), &[], rx, lives).finish();
	let want = Some("part two opened part one's FIFO");
	wrong.extend(record_wrong("a live event thread", &record, &events, want, false));
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// A row's record whose watch was removed reads `UNKNOWN` by name, never a
/// pass. Once its watch is removed (`IN_IGNORED`, as `inotify_rm_watch`
/// makes it), inotify reports no later event, so the record can miss part
/// two's open of part one's FIFO. Here the record ends with the removal
/// after part two's opens of `fifo2` (where part two's open of `fifo` came
/// next), and after `after-cat` (before `after-wait`): each must read
/// `UNKNOWN: the record ends early`. The controls: the run's record with
/// the watch kept fails on part two's open of `fifo`, and passes without
/// it. At 69ec6d7d the first record passed, and the second read only as a
/// record without `after-wait`.
#[cfg(target_os = "linux")]
#[test]
fn a_record_whose_watch_was_removed_reads_unknown_never_a_pass() {
	const ENDS_EARLY: &str = "UNKNOWN: the record ends early: its watch was removed";
	// The run's record, up to the event `at`, then the removal.
	let removed_at = |at: &str, mask: u32| {
		let mut queue = dev_fd_record(true, true);
		let event = inotify_event(at, mask);
		queue.truncate(queue.iter().position(|e| *e == event).expect("the event"));
		queue.push(inotify_event("", fifo_watch::IGNORED));
		queue
	};
	let cases = [
		("removed after fifo2's opens", removed_at("file-000", libc::IN_CREATE), Err(ENDS_EARLY)),
		("removed before after-wait", removed_at("after-wait", libc::IN_CREATE), Err(ENDS_EARLY)),
		(
			"kept, part two opens fifo",
			dev_fd_record(true, true),
			Err("part two opened part one's FIFO"),
		),
		("kept", dev_fd_record(false, true), Ok(vec![])),
	];
	let wrong: Vec<String> = cases
		.into_iter()
		.filter_map(|(case, queue, want)| decide_wrong(case, queue, None, GOOD_END, want))
		.collect();
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// A row's record with part two's open of part one's FIFO fails, never
/// skips. A record from an inotify that reports no FIFO open is the rows'
/// skip ([`fifo_watch::blind`]); a record with an open of a FIFO anywhere
/// is not one. Here part one's opens of `fifo` came before the watch, so
/// the record has none before `after-cat`, but it has part two's open of
/// `fifo`: the row must fail on it. The controls: gVisor's record (no FIFO
/// open at all) is the skip, and the whole record fails. At 69ec6d7d the
/// first record was the skip.
#[cfg(target_os = "linux")]
#[test]
fn a_record_with_part_twos_open_of_part_ones_fifo_fails_never_a_skip() {
	const OPENED: &str = "part two opened part one's FIFO";
	let whole = dev_fd_record(true, true);
	let cat = inotify_event("after-cat", libc::IN_CREATE);
	let (before, after) = whole.split_at(whole.iter().position(|e| *e == cat).expect("after-cat"));
	let open = inotify_event("fifo", libc::IN_OPEN);
	let mut late: Vec<Vec<u8>> = before.iter().filter(|e| **e != open).cloned().collect();
	late.extend_from_slice(after);
	let cases = [
		("part one's opens before the watch", late, Err(OPENED)),
		("gVisor's", dev_fd_record(false, false), Ok(vec![NO_FIFO_OPENS])),
		("whole", whole, Err(OPENED)),
	];
	let wrong: Vec<String> = cases
		.into_iter()
		.filter_map(|(case, queue, want)| decide_wrong(case, queue, None, GOOD_END, want))
		.collect();
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// A row whose record cannot tell (an inotify that reports no FIFO open)
/// still checks its run's end: a run that timed out, or that ended wrong,
/// reads `UNKNOWN`, never a skip. Here gVisor's record, with the order of
/// part two's opens not seen (as
/// [`the_reader_first_row_says_when_it_did_not_see_its_order`] takes it),
/// and a run that timed out with no output, or that ended with no output.
/// The controls: the same record of a run with a good end is the two
/// skips, and the whole record of a run that timed out fails (not
/// `UNKNOWN`). At 69ec6d7d the first two were the skips.
#[cfg(target_os = "linux")]
#[test]
fn a_run_that_timed_out_without_fifo_opens_reads_unknown_never_a_skip() {
	let order = fifo_watch::Order {
		note:     format!("{}: `late` came by the clock", fifo_watch::NOT_SEEN),
		by_clock: true,
	};
	let not_seen = format!("UNKNOWN: {}", fifo_watch::NOT_SEEN);
	let (gvisor, timed_out, no_output) =
		(dev_fd_record(false, false), (true, "", 50), (false, "", 50));
	let cases = [
		("gVisor's, timed out", gvisor.clone(), timed_out, Err("UNKNOWN: the run did not end")),
		("gVisor's, no output", gvisor.clone(), no_output, Err("UNKNOWN: an inherited fd")),
		("gVisor's, good end", gvisor, GOOD_END, Ok(vec![NO_FIFO_OPENS, not_seen.as_str()])),
		("whole, timed out", dev_fd_record(false, true), timed_out, Err("the run did not end")),
	];
	let wrong: Vec<String> = cases
		.into_iter()
		.filter_map(|(case, queue, end, want)| decide_wrong(case, queue, Some(&order), end, want))
		.collect();
	assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// The end of a run of a row that is right, as [`dev_fd_end`] reads it,
/// with the host's descriptor 50.
#[cfg(target_os = "linux")]
const GOOD_END: (bool, &str, i32) =
	(false, "/dev/fd/50: Bad file descriptor\nstatus 1\nhas\nrefused\n", 50);

/// What a decision row finds wrong in what [`dev_fd_decide`] makes of the
/// record `queue` of `case`, with the reader's `order` (none: row 1's
/// order) and the run's `end`: an `Err` that does not start with `want`'s,
/// or skips that do not start with `want`'s, one each, in order.
#[cfg(target_os = "linux")]
fn decide_wrong(
	case: &str,
	queue: Vec<Vec<u8>>,
	order: Option<&fifo_watch::Order>,
	end: (bool, &str, i32),
	want: Result<Vec<&str>, &str>,
) -> Option<String> {
	let stray = if order.is_some() {
		Schedule::ReaderFirst
	} else {
		Schedule::WriterFirst
	};
	let (record, events) = read_record(queue, None);
	let got = dev_fd_decide(Some(stray), &events, order, end, "fifo2");
	let right = match (&want, &got) {
		(Ok(want), Ok(skips)) => {
			skips.len() == want.len() && skips.iter().zip(want).all(|(s, w)| s.starts_with(w))
		},
		(Err(want), Err(why)) => why.starts_with(want),
		_ => false,
	};
	(!right).then(|| {
		let said: Vec<&str> = record.lines().filter(|l| l.contains("UNKNOWN")).collect();
		format!(
			"{case}: {} events, decided {got:?}, want {want:?}, the record says {said:?}",
			events.len()
		)
	})
}

/// What a record row finds wrong in the record `events` (its text
/// `record`) of `case`: a verdict that does not start with `want` (`None`:
/// a pass), or a reading as an inotify that reports no FIFO open that is
/// not `blind`.
#[cfg(target_os = "linux")]
fn record_wrong(
	case: &str,
	record: &str,
	events: &[(String, u32)],
	want: Option<&str>,
	blind: bool,
) -> Option<String> {
	let verdict = fifo_watch::verdict(events, "fifo2");
	let right = match (want, &verdict) {
		(None, Ok(())) => true,
		(Some(want), Err(got)) => got.starts_with(want),
		_ => false,
	};
	let read_blind = fifo_watch::blind(events);
	(!right || read_blind != blind).then(|| {
		let said: Vec<&str> = record.lines().filter(|l| l.contains("UNKNOWN")).collect();
		format!(
			"{case}: {} events, verdict {verdict:?}, read as an inotify that reports no FIFO open: \
			 {read_blind} (want {blind}), the record says {said:?}",
			events.len()
		)
	})
}

/// A fault of one read of a record ([`read_record`]).
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug)]
enum Fault {
	/// The read fails with this `errno`.
	Errno(i32),
	/// The read ends 8 bytes before the end of its last event.
	Cut,
}

/// The record of a run of a row as inotify's queue holds it, one event
/// each: part one's opens and last closes of `fifo`, `after-cat`,
/// `after-wait`, part two's opens of `fifo2`, 288 files made in the
/// directory, with `forbidden` an open of `fifo`, and part two's last
/// closes of `fifo2`. Without `fifo_opens`, the record of an inotify that
/// reports no FIFO open nor a FIFO writer's last close (gVisor's): no such
/// event of `fifo` or `fifo2`. Each event is 32 bytes, so a read of 16 KiB
/// takes 512.
#[cfg(target_os = "linux")]
fn dev_fd_record(forbidden: bool, fifo_opens: bool) -> Vec<Vec<u8>> {
	let (open, create) = (libc::IN_OPEN, libc::IN_CREATE);
	let (written, unwritten) = (libc::IN_CLOSE_WRITE, libc::IN_CLOSE_NOWRITE);
	let files: Vec<String> = (0..288).map(|i| format!("file-{i:03}")).collect();
	let mut list = vec![("fifo", open), ("fifo", open), ("fifo", written), ("fifo", unwritten)];
	for mark in ["after-cat", "after-wait"] {
		list.extend([(mark, create), (mark, open), (mark, written)]);
	}
	list.extend([("fifo2", open), ("fifo2", open)]);
	for file in &files {
		list.extend([(file.as_str(), create), (file.as_str(), open), (file.as_str(), written)]);
	}
	if forbidden {
		list.push(("fifo", open));
	}
	list.extend([("fifo2", written), ("fifo2", unwritten)]);
	if !fifo_opens {
		list.retain(|&(name, mask)| !name.starts_with("fifo") || mask & (open | written) == 0);
	}
	list
		.into_iter()
		.map(|(name, mask)| inotify_event(name, mask))
		.collect()
}

/// An event of inotify's queue: wd 1, `mask`, cookie 0, and `name`,
/// NUL-padded to 16 bytes (none, with len 0, where `name` is empty).
#[cfg(target_os = "linux")]
fn inotify_event(name: &str, mask: u32) -> Vec<u8> {
	let len = if name.is_empty() { 0 } else { 16 };
	let mut event: Vec<u8> = [1, mask, 0, len]
		.into_iter()
		.flat_map(u32::to_ne_bytes)
		.collect();
	let mut named = name.as_bytes().to_vec();
	named.resize(len as usize, 0);
	event.extend(named);
	event
}

/// A stand-in for `read(2)` of an inotify queue that holds the events
/// `queue`: it serves them as the kernel does (whole events, at most a
/// buffer's length a read; `EAGAIN` once the queue is empty), with `fault`
/// on the read it numbers.
#[cfg(target_os = "linux")]
fn serve(
	queue: Vec<Vec<u8>>,
	fault: Option<(usize, Fault)>,
) -> impl FnMut(&std::os::fd::OwnedFd, &mut [u8]) -> std::io::Result<usize> + Send + 'static {
	let (mut calls, mut next) = (0, 0);
	move |_: &std::os::fd::OwnedFd, buf: &mut [u8]| -> std::io::Result<usize> {
		calls += 1;
		let fault = fault.filter(|&(at, _)| at == calls).map(|(_, fault)| fault);
		if let Some(Fault::Errno(errno)) = fault {
			return Err(std::io::Error::from_raw_os_error(errno));
		}
		if next == queue.len() {
			return Err(std::io::Error::from_raw_os_error(libc::EAGAIN));
		}
		let mut n = 0;
		while let Some(event) = queue.get(next)
			&& n + event.len() <= buf.len()
		{
			buf[n..n + event.len()].copy_from_slice(event);
			n += event.len();
			next += 1;
		}
		Ok(if matches!(fault, Some(Fault::Cut)) {
			n - 8
		} else {
			n
		})
	}
}

/// The record [`fifo_watch::events`] makes of the inotify events `queue`,
/// served by [`serve`] with `fault`: its text and events.
#[cfg(target_os = "linux")]
fn read_record(queue: Vec<Vec<u8>>, fault: Option<(usize, Fault)>) -> (String, Vec<(String, u32)>) {
	// No descriptor is read, but `events` waits on one: a pipe's read end,
	// and no wait, as after a stop.
	let (fd, _) = std::io::pipe().expect("pipe");
	let stop = std::sync::atomic::AtomicBool::new(true);
	fifo_watch::events(Ok(fd.into()), &[], &stop, std::time::Instant::now(), serve(queue, fault))
}

/// The order of part two's opens in a row.
#[cfg_attr(not(target_os = "linux"), allow(dead_code, reason = "the rows run on Linux only"))]
#[derive(Clone, Copy)]
enum Schedule {
	/// Part two's command (the writer) starts, then its `cat`.
	WriterFirst,
	/// Part two's `cat` waits in its open, then its command starts.
	ReaderFirst,
}

/// The run and checks of
/// [`a_deferred_command_keeps_the_hosts_inherited_fds_but_takes_none_by_dev_fd`];
/// with `stray`, of the row with that order of part two's opens, and with
/// `blind` as where no thread's system call can be read
/// ([`fifo_watch::stray_reader`]). Returns what the run could not check,
/// each `UNKNOWN: <why>`: that the inotify reports no FIFO open (the run's
/// end alone is then checked: [`dev_fd_decide`]), and that the order of
/// part two's opens was not seen.
async fn dev_fd_run(stray: Option<Schedule>, blind: bool) -> Vec<String> {
	let dir = tempfile::tempdir().expect("temp dir");
	// Part two's FIFO, the one name part two opens.
	let two = "fifo2";
	// Both FIFOs, whatever part two opens.
	let (host, n) = dev_fd_fixture(dir.path(), &["fifo", "fifo2"]);
	let script = dev_fd_script(stray, two, n);
	let (tx, rx) = flume::unbounded::<String>();
	let watch = fifo_watch::Watch::start(dir.path(), &["fifo", two], rx);
	let late = matches!(stray, Some(Schedule::ReaderFirst)).then_some(two);
	let reader = stray.map(|_| fifo_watch::stray_reader(dir.path(), "fifo", late, blind));
	let result = Shell::new(None)
		.run(
			ShellRunOptions {
				command: script,
				cwd: Some(dir.path().to_string_lossy().into_owned()),
				..Default::default()
			},
			Some(tx),
			CancelToken::new(Some(10_000)),
		)
		.await
		.expect("run");
	drop(host);
	let reader = reader.map(|r| {
		r.join()
			.unwrap_or_else(|_| Err("the reader thread panicked".to_owned()))
	});
	let (raw, record, events) = watch.finish();
	let output = strip_prefixes(&raw);
	let fds = std::fs::read_to_string(dir.path().join("fds"))
		.unwrap_or_else(|error| format!("UNKNOWN: the command wrote no list ({error})\n"));
	let order = reader
		.as_ref()
		.and_then(|r| r.as_ref().ok())
		.map(|(_, order)| order);
	let schedule = order
		.filter(|order| !order.note.is_empty())
		.map_or_else(String::new, |order| format!("-- part two's order --\n{}\n", order.note));
	let report =
		format!("-- the first command's descriptors (ls -l /proc/$$/fd) --\n{fds}{schedule}{record}");
	if let Some(Err(error)) = &reader {
		panic!(
			"UNKNOWN: the test's reader of part one's FIFO failed ({error}): {output:?}\n{report}"
		);
	}
	match dev_fd_decide(stray, &events, order, (result.timed_out, &output, n), two) {
		Ok(skips) => skips,
		Err(why) => panic!("{why}\n{report}"),
	}
}

/// The skip of a row whose record comes from an inotify that reports no
/// FIFO open ([`fifo_watch::blind`]). The gVisor entries of
/// `.github/sami-checks/known-failures.txt` start with it.
const NO_FIFO_OPENS: &str = "UNKNOWN: the record has no open of fifo before after-cat, so this \
                             kernel's inotify reports no FIFO open and cannot tell whether part \
                             two opened part one's FIFO";

/// What the end of a run of [`dev_fd_run`] decides, with `stray` (none: the
/// test itself), the run's record `events`, the order its reader saw, and
/// the run's end `(timed_out, output, n)` ([`dev_fd_end`]): `Ok` with what
/// the run could not check, each `UNKNOWN: <why>` (a skip, as rust-test.sh
/// and sami-checks read it), or `Err` with why the row fails. A row whose
/// record comes from an inotify that reports no FIFO open (gVisor's) cannot
/// see part two's open of part one's FIFO: it checks no record, and says
/// so. Its run's end is checked all the same: a run that timed out or
/// ended wrong is `UNKNOWN` there, never a skip
/// ([`a_run_that_timed_out_without_fifo_opens_reads_unknown_never_a_skip`]).
/// Elsewhere the record's verdict comes first, then the run's end.
fn dev_fd_decide(
	stray: Option<Schedule>,
	events: &[(String, u32)],
	order: Option<&fifo_watch::Order>,
	(timed_out, output, n): (bool, &str, i32),
	two: &str,
) -> Result<Vec<String>, String> {
	let no_fifo_opens = stray.is_some() && fifo_watch::blind(events);
	let mut skips = Vec::new();
	if no_fifo_opens {
		skips.push(NO_FIFO_OPENS.to_owned());
	}
	if let Some(order) = order
		&& order.by_clock
	{
		skips.push(format!("UNKNOWN: {}", order.note));
	}
	let end = dev_fd_end(timed_out, output, n);
	if no_fifo_opens {
		return match end {
			Ok(()) => Ok(skips),
			Err(why) => {
				Err(format!("UNKNOWN: {why}; the record cannot tell why: {}", skips.join("; ")))
			},
		};
	}
	if let Some(Err(why)) = stray.map(|_| fifo_watch::verdict(events, two)) {
		return Err(format!("{why}: {output:?}"));
	}
	end.map(|()| skips)
}

/// The FIFOs `fifos` in `dir`, and the host's descriptor, with its number:
/// a pipe's read end without close-on-exec, at 50 or above, holding a line;
/// its write end is closed, so a read ends.
fn dev_fd_fixture(dir: &std::path::Path, fifos: &[&str]) -> (std::os::fd::OwnedFd, i32) {
	use std::{
		io::Write as _,
		os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd},
	};

	for name in fifos {
		let fifo = std::ffi::CString::new(dir.join(name).into_os_string().into_encoded_bytes())
			.expect("path");
		// SAFETY: `fifo` is a NUL-terminated string that outlives the call.
		assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0, "mkfifo {name}");
	}
	let (read, mut write) = std::io::pipe().expect("pipe");
	write.write_all(b"HOST-ONLY\n").expect("write");
	drop(write);
	// SAFETY: F_DUPFD makes a new descriptor of `read`'s pipe without
	// close-on-exec.
	let n = unsafe { libc::fcntl(read.as_raw_fd(), libc::F_DUPFD, 50) };
	assert!(n >= 50, "F_DUPFD: {}", std::io::Error::last_os_error());
	drop(read);
	// SAFETY: `n` is a new descriptor nothing else owns.
	(unsafe { OwnedFd::from_raw_fd(n) }, n)
}

/// The checks of the end of a run of [`dev_fd_run`], whose host descriptor
/// is `n`: the run ended before its token, the command had the host's
/// descriptor (`has`), and `/dev/fd/<n>` was refused as a closed
/// descriptor. `Err` with the first check that failed.
fn dev_fd_end(timed_out: bool, output: &str, n: i32) -> Result<(), String> {
	if timed_out {
		return Err(format!("the run did not end before its token: {output:?}"));
	}
	let lines: Vec<&str> = output
		.lines()
		.filter(|l| !l.ends_with("Bad file descriptor"))
		.collect();
	if lines != ["status 1", "has", "refused"] {
		return Err(format!(
			"an inherited fd did not reach the process, or /dev/fd/{n} took the host's object: \
			 {output:?}"
		));
	}
	if !output
		.lines()
		.any(|l| l.ends_with(&format!("/dev/fd/{n}: Bad file descriptor")))
	{
		return Err(format!("/dev/fd/{n} was not refused as a closed fd: {output:?}"));
	}
	Ok(())
}

/// The script of [`dev_fd_run`]: part two's FIFO is `two`, and `n` the
/// host's descriptor.
fn dev_fd_script(stray: Option<Schedule>, two: &str, n: i32) -> String {
	// With `stray`, part one's command marks that its `> fifo` has opened
	// (`opened`), and ends only once the reader is open (`held`).
	let held = if stray.is_some() {
		": > opened; until [ -e held ]; do :; done; "
	} else {
		""
	};
	let part_two = if matches!(stray, Some(Schedule::ReaderFirst)) {
		format!(
			"cat {two} &
until [ -e late ]; do :; done
/bin/sh -c 'cat <&3 > took' > {two} 3< /dev/fd/{n} &
wait $!
echo \"status $?\"
wait"
		)
	} else {
		format!(
			"/bin/sh -c 'cat <&3 > took' > {two} 3< /dev/fd/{n} &
cat {two}
wait $!
echo \"status $?\""
		)
	};
	format!(
		"/bin/sh -c '{held}ls -l /proc/$$/fd > fds 2>&1; if [ -e /dev/fd/{n} ]; then echo has; else \
		 echo none; fi > kept' > fifo &
cat fifo
: > after-cat
wait
: > after-wait
{part_two}
cat kept; if [ -e took ]; then echo took; cat took; else echo refused; fi"
	)
}

/// What a run did to its FIFOs, for the rows' verdict (`verdict`)
/// and the report of a failed check: every open, last close and creation in
/// the run's directory, in the kernel's order (inotify), each with the time
/// the record read it, read until the queue is empty after the run (a read
/// of the queue that fails ends the record, and its verdict is then
/// `UNKNOWN`); the FIFOs' holders, read once, if the run has not ended after
/// 5 s; and the run's output, with the time each chunk came.
///
/// A last close is that of an open file description, which every copy of it
/// keeps open: a copy in a process another thread of this process forked,
/// or a reference another thread holds for a moment (a fork, or a listing of
/// `/proc/self/fd`, under way), whose close of the description may wait
/// until that thread runs again. So the order shows when an end outlived its
/// holder's close, even where no descriptor table names a holder by then.
/// While the run goes, the record reads no descriptor: a read of
/// `/proc/<pid>/fd` takes such a reference to every description it lists.
/// Linux only; elsewhere the report has the output alone.
#[cfg(target_os = "linux")]
mod fifo_watch {
	use std::{
		fmt::Write as _,
		fs::File,
		io,
		os::{
			fd::{AsRawFd as _, FromRawFd as _, OwnedFd},
			unix::{
				ffi::OsStrExt as _,
				fs::{FileExt as _, MetadataExt as _, OpenOptionsExt as _},
			},
		},
		path::{Path, PathBuf},
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
		thread::JoinHandle,
		time::{Duration, Instant},
	};

	/// How long a run goes before the record reads the FIFOs' holders.
	const HUNG: Duration = Duration::from_secs(5);

	/// inotify's `IN_Q_OVERFLOW`: the queue lost events.
	const OVERFLOW: u32 = 0x0000_4000;

	/// inotify's `IN_IGNORED`: the watch was removed (by `inotify_rm_watch`,
	/// or as its directory went), and reports no later event.
	pub(super) const IGNORED: u32 = 0x0000_8000;

	/// inotify's `IN_ONESHOT`, which no event reports: here the mark of a
	/// read of the queue that failed, the last event of a short record.
	const READ_FAILED: u32 = 0x8000_0000;

	/// What a row says where it did not see the order of part two's opens
	/// ([`stray_reader`] with `late`).
	pub(super) const NOT_SEEN: &str = "the order of part two's opens was not seen";

	/// The events of a record: each one's name and mask, in the kernel's
	/// order.
	pub(super) type Events = Vec<(String, u32)>;

	/// What [`stray_reader`] saw of the order of part two's opens.
	pub(super) struct Order {
		/// What it saw, for the report of a failed check; empty without
		/// `late`.
		pub(super) note:     String,
		/// `late` came by the clock, not once a thread waited in part two's
		/// open: the order was not seen.
		pub(super) by_clock: bool,
	}

	/// The threads that record one run until [`Watch::finish`].
	pub(super) struct Watch {
		stop:   Arc<AtomicBool>,
		events: JoinHandle<(String, Events)>,
		chunks: JoinHandle<(String, String)>,
	}

	impl Watch {
		/// Starts recording the FIFOs `fifos` in `dir`, and the output
		/// chunks `rx` brings.
		pub(super) fn start(dir: &Path, fifos: &[&str], rx: flume::Receiver<String>) -> Self {
			Self::start_reading(dir, fifos, rx, read_fd)
		}

		/// [`Watch::start`], with `read` for `read(2)` of the inotify queue
		/// (a test's stand-in).
		pub(super) fn start_reading(
			dir: &Path,
			fifos: &[&str],
			rx: flume::Receiver<String>,
			read: impl FnMut(&OwnedFd, &mut [u8]) -> io::Result<usize> + Send + 'static,
		) -> Self {
			let start = Instant::now();
			let stop = Arc::new(AtomicBool::new(false));
			let paths: Vec<PathBuf> = fifos
				.iter()
				.map(|name| std::fs::canonicalize(dir.join(name)).unwrap_or_else(|_| dir.join(name)))
				.collect();
			let inotify = watch_dir(dir);
			let events = {
				let stop = Arc::clone(&stop);
				std::thread::Builder::new()
					.name("fifo-events".to_owned())
					.spawn(move || events(inotify, &paths, &stop, start, read))
					.expect("the FIFO event thread")
			};
			let chunks = {
				let stop = Arc::clone(&stop);
				std::thread::Builder::new()
					.name("fifo-chunks".to_owned())
					.spawn(move || chunks(&rx, &stop, start))
					.expect("the output thread")
			};
			Self { stop, events, chunks }
		}

		/// Stops the threads: the run's whole output, the record, and its
		/// events.
		pub(super) fn finish(self) -> (String, String, Events) {
			self.stop.store(true, Ordering::SeqCst);
			let (events, list) = self
				.events
				.join()
				.unwrap_or_else(|_| ("UNKNOWN: the event thread panicked\n".to_owned(), Events::new()));
			let (raw, chunks) = self.chunks.join().unwrap_or_else(|_| {
				(String::new(), "UNKNOWN: the output thread panicked\n".to_owned())
			});
			let record = format!(
				"-- the opens, last closes and creations in the run's directory (inotify, in the \
				 kernel's order) --\n{events}-- output chunks over time --\n{chunks}"
			);
			(raw, record, list)
		}
	}

	/// A reader of the FIFO `name` in `dir` that nobody reads, opened once
	/// `opened` is made in `dir` (by a writer of the FIFO whose open has
	/// returned, so the FIFO's first reader has opened it too), and then
	/// the file `held` in `dir`. With `late` (part two's FIFO), then the
	/// file `late` in `dir`, once [`part_two_order`] has seen what it looks
	/// for, as where no thread's system call can be read with `blind`; with
	/// what it saw. `held` and `late` are made also after an error, so a
	/// command that waits for them ends. `opened` goes by an event, not by
	/// a look at the name.
	pub(super) fn stray_reader(
		dir: &Path,
		name: &str,
		late: Option<&str>,
		blind: bool,
	) -> JoinHandle<Result<(File, Order), String>> {
		// Watched before the run starts, so that no event is missed.
		let inotify = watch_dir(dir);
		let (dir, name) = (dir.to_path_buf(), name.to_owned());
		let late = late.map(|two| dir.join(two));
		std::thread::Builder::new()
			.name("fifo-stray".to_owned())
			.spawn(move || {
				let end = Instant::now() + Duration::from_secs(8);
				let inotify = inotify.map_err(|error| format!("no inotify watch ({error})"));
				let opened = inotify.as_ref().map_err(String::clone).and_then(|fd| {
					let mut marked = false;
					while !marked {
						if Instant::now() > end {
							return Err("no `opened` in 8 s".to_owned());
						}
						read_events(fd, 5, &mut read_fd, |named, mask| {
							marked |= named == "opened" && mask & libc::IN_CREATE != 0;
						})
						.map_err(|error| format!("a read of the inotify queue failed ({error})"))?;
					}
					File::options()
						.read(true)
						.custom_flags(libc::O_NONBLOCK)
						.open(dir.join(&name))
						.map_err(|error| format!("open of {name}: {error}"))
				});
				let held = File::create(dir.join("held")).map_err(|error| format!("held: {error}"));
				let order = late.map_or_else(
					|| Ok(Order { note: String::new(), by_clock: false }),
					|two| {
						let seen = inotify
							.as_ref()
							.map_err(String::clone)
							.and_then(|fd| part_two_order(&two, fd, end, blind));
						File::create(dir.join("late"))
							.map_err(|error| format!("late: {error}"))
							.and(seen)
					},
				);
				let reader = opened?;
				held?;
				Ok((reader, order?))
			})
			.expect("the reader thread")
	}

	/// Once a thread of this process waits in the open of the FIFO `fifo`
	/// ([`waiting_open`]), which thread, and when; an error if none does
	/// before `end`. Where this thread's own
	/// `/proc/thread-self/syscall` shows no system call (a kernel without
	/// that file), and with `blind`, by the clock: 500 ms after `after-wait`
	/// (an event of `fd`), or at `end` without it; the order was then not
	/// seen.
	fn part_two_order(
		fifo: &Path,
		fd: &OwnedFd,
		end: Instant,
		blind: bool,
	) -> Result<Order, String> {
		let meta =
			std::fs::metadata(fifo).map_err(|error| format!("stat of {}: {error}", fifo.display()))?;
		let id = (meta.dev(), meta.ino());
		let start = Instant::now();
		let readable = std::fs::read_to_string("/proc/thread-self/syscall").is_ok_and(|call| {
			call
				.split_whitespace()
				.next()
				.is_some_and(|nr| nr.parse::<libc::c_long>().is_ok())
		});
		if blind || !readable {
			let mut made = false;
			while !made && Instant::now() < end {
				read_events(fd, 5, &mut read_fd, |named, mask| {
					made |= named == "after-wait" && mask & libc::IN_CREATE != 0;
				})
				.map_err(|error| format!("a read of the inotify queue failed ({error})"))?;
			}
			let when = if made {
				std::thread::sleep(Duration::from_millis(500));
				"500 ms after after-wait"
			} else {
				"in 8 s without an after-wait"
			};
			let why = if blind {
				"the row took this way"
			} else {
				"no system call in /proc/thread-self/syscall"
			};
			return Ok(Order {
				note:     format!("{NOT_SEEN}: `late` came {when} ({why})"),
				by_clock: true,
			});
		}
		let mem = File::open("/proc/self/mem")
			.map_err(|error| format!("open of /proc/self/mem: {error}"))?;
		while Instant::now() < end {
			if let Some(found) = waiting_open(id, &mem) {
				let note = format!(
					"reader first: {found}, {:.3} ms after the look began; then `late`",
					ms(start.elapsed())
				);
				return Ok(Order { note, by_clock: false });
			}
			std::thread::sleep(Duration::from_micros(200));
		}
		Err(format!("no thread of this process waited in an open of {} in 8 s", fifo.display()))
	}

	/// A thread of this process that waits in an `openat` of the file `id`
	/// (device, inode) that can wait (no `O_PATH`, no `O_NONBLOCK`): its id
	/// and name and the path, read from `/proc/self/task/<tid>/syscall`
	/// (number, then the arguments) and, at the path's address, from `mem`.
	fn waiting_open(id: (u64, u64), mem: &File) -> Option<String> {
		let quick = u64::try_from(libc::O_PATH | libc::O_NONBLOCK).ok()?;
		std::fs::read_dir("/proc/self/task")
			.ok()?
			.flatten()
			.find_map(|task| {
				let tid = task.file_name().to_string_lossy().into_owned();
				let call = std::fs::read_to_string(format!("/proc/self/task/{tid}/syscall")).ok()?;
				let mut fields = call.split_whitespace();
				if fields.next()?.parse::<libc::c_long>().ok()? != libc::SYS_openat {
					return None;
				}
				let mut arg = || u64::from_str_radix(fields.next()?.trim_start_matches("0x"), 16).ok();
				let (dirfd, at, flags) = (arg()?, arg()?, arg()?);
				if flags & quick != 0 {
					return None;
				}
				let bytes = path_at(mem, at)?;
				let path = std::ffi::OsStr::from_bytes(&bytes);
				// Relative to a descriptor of the thread's table, unless the path
				// is absolute or the descriptor is `AT_FDCWD` (a negative int).
				let dirfd = dirfd & 0xffff_ffff;
				let full = if bytes.starts_with(b"/") || dirfd >= 0x8000_0000 {
					PathBuf::from(path)
				} else {
					PathBuf::from(format!("/proc/self/task/{tid}/fd/{dirfd}")).join(path)
				};
				let meta = std::fs::metadata(&full).ok()?;
				((meta.dev(), meta.ino()) == id).then(|| {
					let comm = std::fs::read_to_string(format!("/proc/self/task/{tid}/comm"))
						.unwrap_or_default();
					format!("thread {tid} ({}) waited in openat of {}", comm.trim(), full.display())
				})
			})
	}

	/// The NUL-terminated string at the address `at` of `mem` (this
	/// process's memory).
	fn path_at(mem: &File, at: u64) -> Option<Vec<u8>> {
		let mut buf = vec![0_u8; 4096];
		let n = mem.read_at(&mut buf, at).ok()?;
		let end = buf.get(..n)?.iter().position(|&b| b == 0)?;
		buf.truncate(end);
		Some(buf)
	}

	/// Milliseconds in `d`.
	const fn ms(d: Duration) -> f64 {
		d.as_secs_f64() * 1e3
	}

	/// An inotify descriptor that reports the opens, last closes and
	/// creations in `dir`.
	fn watch_dir(dir: &Path) -> io::Result<OwnedFd> {
		// SAFETY: inotify_init1 takes flags and returns a new descriptor or -1.
		let raw = unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
		if raw < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: `raw` is a new descriptor nothing else owns.
		let fd = unsafe { OwnedFd::from_raw_fd(raw) };
		let path = std::ffi::CString::new(dir.as_os_str().as_bytes())?;
		let mask = libc::IN_OPEN | libc::IN_CLOSE_WRITE | libc::IN_CLOSE_NOWRITE | libc::IN_CREATE;
		// SAFETY: `fd` is an inotify descriptor and `path` a NUL-terminated
		// string, both alive for the call.
		if unsafe { libc::inotify_add_watch(fd.as_raw_fd(), path.as_ptr(), mask) } < 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(fd)
	}

	/// `read(2)` of `fd` into `buf`.
	fn read_fd(fd: &OwnedFd, buf: &mut [u8]) -> io::Result<usize> {
		// SAFETY: `buf` is valid for writes of its whole length.
		let n = unsafe { libc::read(fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
		usize::try_from(n).map_err(|_| io::Error::last_os_error())
	}

	/// The events `fd` has within `wait_ms` milliseconds, as `read` reads
	/// them (`read(2)`, or a test's stand-in): `f` gets each one's name and
	/// mask. Returns how many there were: 0 where the queue is empty
	/// (`EAGAIN`). A read that `EINTR` stopped is made again; a read that
	/// fails otherwise, or that ends inside an event, is an error.
	fn read_events(
		fd: &OwnedFd,
		wait_ms: i32,
		read: &mut impl FnMut(&OwnedFd, &mut [u8]) -> io::Result<usize>,
		mut f: impl FnMut(&str, u32),
	) -> io::Result<usize> {
		let mut pfd = libc::pollfd { fd: fd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: one `pollfd`, valid for the call.
		unsafe { libc::poll(&raw mut pfd, 1, wait_ms) };
		let mut buf = [0_u8; 16 << 10];
		let n = loop {
			match read(fd, &mut buf) {
				Ok(n) => break n.min(buf.len()),
				Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
				Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(0),
				Err(error) => return Err(error),
			}
		};
		let (mut at, mut count) = (0, 0);
		// Each event: wd, mask, cookie and len (four 32-bit fields), then a
		// name of len bytes, NUL-padded.
		while at + 16 <= n {
			let field = |i: usize| {
				u32::from_ne_bytes([buf[at + i], buf[at + i + 1], buf[at + i + 2], buf[at + i + 3]])
			};
			let (mask, len) = (field(4), field(12) as usize);
			if at + 16 + len > n {
				break;
			}
			let named = &buf[at + 16..at + 16 + len];
			let named = named.split(|&b| b == 0).next().unwrap_or_default();
			f(&String::from_utf8_lossy(named), mask);
			at += 16 + len;
			count += 1;
		}
		if at < n {
			return Err(io::Error::new(
				io::ErrorKind::UnexpectedEof,
				format!("short read: its {n} bytes end inside the event at byte {at}"),
			));
		}
		Ok(count)
	}

	/// The names of the inotify event kinds in `mask`.
	fn kinds(mask: u32) -> String {
		[
			(libc::IN_OPEN, "open"),
			(libc::IN_CLOSE_WRITE, "last-close(written)"),
			(libc::IN_CLOSE_NOWRITE, "last-close(not-written)"),
			(libc::IN_CREATE, "create"),
			(OVERFLOW, "QUEUE-OVERFLOW"),
			(IGNORED, "WATCH-REMOVED"),
		]
		.into_iter()
		.filter(|&(bit, _)| mask & bit != 0)
		.map(|(_, kind)| kind)
		.collect::<Vec<_>>()
		.join("+")
	}

	/// Every event `inotify` reports until `stop`, and those it has then, as
	/// `read` reads them (`read(2)`, or a test's stand-in): one line each
	/// with the time it was read, and the list; and, once, the holders of
	/// `fifos` if the run has not ended after [`HUNG`]. After `stop`, until a
	/// read finds the queue empty. A read that fails ends the record: its
	/// last event is then [`READ_FAILED`], with the error as its name.
	pub(super) fn events(
		inotify: io::Result<OwnedFd>,
		fifos: &[PathBuf],
		stop: &AtomicBool,
		start: Instant,
		mut read: impl FnMut(&OwnedFd, &mut [u8]) -> io::Result<usize>,
	) -> (String, Events) {
		let fd = match inotify {
			Ok(fd) => fd,
			Err(error) => return (format!("UNKNOWN: no inotify watch ({error})\n"), Events::new()),
		};
		let mut out = String::new();
		let mut list = Events::new();
		let mut looked = false;
		loop {
			let done = stop.load(Ordering::SeqCst);
			// After the stop, no wait: read until the queue is empty.
			let got = read_events(&fd, if done { 0 } else { 5 }, &mut read, |named, mask| {
				let _ = writeln!(out, "{:>10.3} ms {named} {}", ms(start.elapsed()), kinds(mask));
				list.push((named.to_owned(), mask));
			});
			let got = match got {
				Ok(got) => got,
				Err(error) => {
					let _ = writeln!(
						out,
						"{:>10.3} ms UNKNOWN: a read of the inotify queue failed ({error}): the record \
						 is short",
						ms(start.elapsed())
					);
					list.push((error.to_string(), READ_FAILED));
					break;
				},
			};
			if !done && !looked && start.elapsed() >= HUNG {
				looked = true;
				let _ = writeln!(
					out,
					"{:>10.3} ms the run has not ended; the FIFOs' holders: {:?}",
					ms(start.elapsed()),
					holders(fifos)
				);
			}
			if done && got == 0 {
				break;
			}
		}
		if list.is_empty() {
			out.push_str("UNKNOWN: the watch reported no event, not even the FIFOs'\n");
		}
		(out, list)
	}

	/// What the record `events` of a row says of part two, whose FIFO is
	/// `two`: `Err` with why, which starts with `UNKNOWN` where the record
	/// cannot tell. In this order: a record that is short (a read of its
	/// queue failed), that lost events, that ends early (its watch was
	/// removed), or that has no `after-cat` or no `after-wait`, cannot tell;
	/// part one's reader must have had end of file before part two (a last
	/// close of a writer of `fifo` before `after-cat`); part two must open
	/// no FIFO of part one (no open of `fifo` after `after-wait`); and a
	/// record without an open of `two` after `after-wait` cannot tell.
	pub(super) fn verdict(events: &[(String, u32)], two: &str) -> Result<(), String> {
		let first = |name: &str| {
			events
				.iter()
				.position(|(n, m)| n == name && m & libc::IN_CREATE != 0)
		};
		let any = |list: &[(String, u32)], name: &str, bit: u32| {
			list.iter().any(|(n, m)| n == name && m & bit != 0)
		};
		if let Some((error, _)) = events.iter().find(|(_, m)| m & READ_FAILED != 0) {
			return Err(format!(
				"UNKNOWN: the record is short: a read of its inotify queue failed ({error})"
			));
		}
		if events.iter().any(|(_, m)| m & OVERFLOW != 0) {
			return Err("UNKNOWN: the record lost events (QUEUE-OVERFLOW)".to_owned());
		}
		if events.iter().any(|(_, m)| m & IGNORED != 0) {
			return Err(
				"UNKNOWN: the record ends early: its watch was removed (WATCH-REMOVED)".to_owned(),
			);
		}
		let (Some(cat), Some(wait)) = (first("after-cat"), first("after-wait")) else {
			return Err("UNKNOWN: the record has no after-cat or no after-wait".to_owned());
		};
		if !any(&events[..cat], "fifo", libc::IN_CLOSE_WRITE) {
			return Err(
				"part one's reader had no end of file before part two: no last close of a writer of \
				 fifo before after-cat"
					.to_owned(),
			);
		}
		if any(&events[wait..], "fifo", libc::IN_OPEN) {
			return Err(
				"part two opened part one's FIFO: an open of fifo after after-wait".to_owned(),
			);
		}
		if !any(&events[wait..], two, libc::IN_OPEN) {
			return Err(format!("UNKNOWN: the record has no open of {two} after after-wait"));
		}
		Ok(())
	}

	/// Whether the record `events` comes from an inotify that reports no
	/// FIFO open (gVisor's), where [`verdict`] could not see one: the record
	/// is whole (no read of it failed, it lost no event, and its watch was
	/// not removed), shows the whole run (the creations of `after-cat` and
	/// `after-wait`), and has no open of a FIFO of the run (`fifo`, `fifo2`),
	/// though part one's command and `cat` open `fifo` on every run. A record
	/// that is not whole, or that does not show the run (a watch that did
	/// not start, an event thread that died, or a run that ended early),
	/// tells nothing of the kernel, and a record with an open of a FIFO
	/// comes from an inotify that reports them: [`verdict`] reads both.
	pub(super) fn blind(events: &[(String, u32)]) -> bool {
		let made = |name: &str| {
			events
				.iter()
				.any(|(n, m)| n == name && m & libc::IN_CREATE != 0)
		};
		let whole = !events
			.iter()
			.any(|(_, m)| m & (READ_FAILED | OVERFLOW | IGNORED) != 0);
		let fifo_opened = events
			.iter()
			.any(|(n, m)| n.starts_with("fifo") && m & libc::IN_OPEN != 0);
		whole && made("after-cat") && made("after-wait") && !fifo_opened
	}

	/// The access an fdinfo `flags` value gives: `path`, `r`, `w` or `rw`.
	const fn access(flags: Option<u32>) -> &'static str {
		match flags {
			Some(f) if f & 0o10_000_000 != 0 => "path",
			Some(f) if f & 3 == 0 => "r",
			Some(f) if f & 3 == 1 => "w",
			Some(f) if f & 3 == 2 => "rw",
			_ => "?",
		}
	}

	/// `pid <pid> (<name>) <state> parent <ppid>`, from `/proc/<pid>/stat`.
	fn describe(pid: &str) -> String {
		let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
		let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else {
			return format!("pid {pid}");
		};
		if close < open {
			return format!("pid {pid}");
		}
		let mut rest = stat[close + 1..].split_whitespace();
		let (state, parent) = (rest.next().unwrap_or("?"), rest.next().unwrap_or("?"));
		format!("pid {pid} ({}) {state} parent {parent}", &stat[open + 1..close])
	}

	/// Every descriptor of one of `fifos` in the processes `/proc` lists,
	/// and in this process's threads whose descriptor table is their own
	/// (`fifo-release`), with the FIFO's name and its access, sorted.
	fn holders(fifos: &[PathBuf]) -> Vec<String> {
		let me = std::process::id().to_string();
		let mut out = Vec::new();
		let Ok(procs) = std::fs::read_dir("/proc") else {
			return vec!["UNKNOWN: /proc unreadable".to_owned()];
		};
		for entry in procs.flatten() {
			let pid = entry.file_name().to_string_lossy().into_owned();
			if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
				continue;
			}
			let who = if pid == me {
				format!("self {pid}")
			} else {
				describe(&pid)
			};
			let mut tables = vec![(format!("/proc/{pid}"), who)];
			if pid == me
				&& let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task"))
			{
				for task in tasks.flatten() {
					let tid = task.file_name().to_string_lossy().into_owned();
					let comm = std::fs::read_to_string(format!("/proc/{pid}/task/{tid}/comm"))
						.unwrap_or_default();
					if comm.trim() == "fifo-release" {
						tables.push((
							format!("/proc/{pid}/task/{tid}"),
							format!("self thread {tid} fifo-release"),
						));
					}
				}
			}
			for (base, label) in tables {
				let Ok(fds) = std::fs::read_dir(format!("{base}/fd")) else {
					continue;
				};
				for fd in fds.flatten() {
					let Ok(target) = std::fs::read_link(fd.path()) else {
						continue;
					};
					let Some(fifo) = fifos.iter().find(|p| **p == target) else {
						continue;
					};
					let name = fifo.file_name().unwrap_or_default().to_string_lossy();
					let n = fd.file_name().to_string_lossy().into_owned();
					let flags = std::fs::read_to_string(format!("{base}/fdinfo/{n}"))
						.ok()
						.and_then(|info| {
							info
								.lines()
								.find_map(|l| l.strip_prefix("flags:").map(|v| v.trim().to_owned()))
						})
						.and_then(|v| u32::from_str_radix(&v, 8).ok());
					out.push(format!("{name}: {label} fd {n} {}", access(flags)));
				}
			}
		}
		out.sort();
		out
	}

	/// The output `rx` brings until `stop`, and each chunk with the time it
	/// came.
	fn chunks(rx: &flume::Receiver<String>, stop: &AtomicBool, start: Instant) -> (String, String) {
		let mut raw = String::new();
		let mut timeline = String::new();
		loop {
			match rx.recv_timeout(Duration::from_millis(1)) {
				Ok(chunk) => {
					let _ = writeln!(timeline, "{:>10.3} ms {chunk:?}", ms(start.elapsed()));
					raw.push_str(&chunk);
				},
				Err(flume::RecvTimeoutError::Disconnected) => break,
				Err(flume::RecvTimeoutError::Timeout) if stop.load(Ordering::SeqCst) => break,
				Err(flume::RecvTimeoutError::Timeout) => {},
			}
		}
		for chunk in rx.drain() {
			raw.push_str(&chunk);
		}
		(raw, timeline)
	}
}

/// Off Linux there is no inotify or `/proc` to read: the output alone.
#[cfg(not(target_os = "linux"))]
mod fifo_watch {
	/// The run's output, collected until [`Watch::finish`].
	pub(super) struct Watch(flume::Receiver<String>);

	impl Watch {
		/// Collects the output chunks `rx` brings.
		pub(super) const fn start(
			_dir: &std::path::Path,
			_fifos: &[&str],
			rx: flume::Receiver<String>,
		) -> Self {
			Self(rx)
		}

		/// The run's whole output, a record that says nothing was read, and
		/// no events.
		pub(super) fn finish(self) -> (String, String, Vec<(String, u32)>) {
			(self.0.drain().collect(), "-- no FIFO record off Linux --\n".to_owned(), Vec::new())
		}
	}

	/// What a reader saw of part two's order: off Linux, no reader runs.
	#[allow(dead_code, reason = "no reader runs off Linux, so none is made")]
	pub(super) struct Order {
		pub(super) note:     String,
		pub(super) by_clock: bool,
	}

	/// No reader: there is no inotify to say when to open it.
	pub(super) fn stray_reader(
		_dir: &std::path::Path,
		_name: &str,
		_late: Option<&str>,
		_blind: bool,
	) -> std::thread::JoinHandle<Result<(std::fs::File, Order), String>> {
		std::thread::spawn(|| Err("no inotify off Linux".to_owned()))
	}

	/// No record to read.
	pub(super) fn verdict(_events: &[(String, u32)], _two: &str) -> Result<(), String> {
		Err("UNKNOWN: no record off Linux".to_owned())
	}

	/// No record: nothing to say of the kernel.
	pub(super) const fn blind(_events: &[(String, u32)]) -> bool {
		false
	}
}
