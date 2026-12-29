//! zsh/watch on a login database (utmpx), through the obash binary run as
//! `zsh -f -c SCRIPT`, compared with the real zsh 5.9 ([`zsh_oracle`]) run
//! the same way.
//!
//! Both shells read the database with the C library's `getutxent`, whose
//! file is `_PATH_UTMPX` and no other. On Linux each runs in a user and
//! mount namespace of its own (`unshare`), where a tmpfs on `/var/run` holds
//! the test's own file (glibc's utmpx): the sessions are the same on every
//! machine, a runner without any (a container) too. macOS has no namespaces
//! and its `/var/run/utmpx` is root's: both shells read the machine's own
//! database, which is compared when it holds a session (a CI runner's
//! console login). Where none of this can be had, or there is no real zsh,
//! nothing is compared, and the test says so.

#![cfg(unix)]

mod obash_support;
mod zsh_oracle;

#[cfg(any(target_os = "macos", all(target_os = "linux", target_env = "gnu")))]
use std::{path::Path, process::Command};

#[cfg(any(target_os = "macos", all(target_os = "linux", target_env = "gnu")))]
use crate::obash_support::{command, output};

/// The sessions of the fixture: user, terminal line, host (empty: local),
/// login time (2023-11-14 22:13:20 UTC, and a minute later).
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const SESSIONS: [(&str, &str, &str, i32); 4] = [
	("alice", "pts/7", "host.example", 1_700_000_000),
	("bob", "tty2", "", 1_700_000_060),
	("dave", "pts/9", LONG_HOST, 1_700_000_120),
	("erin", "pts/10", FULL_HOST, 1_700_000_180),
];

/// A host name past 16 bytes, as an ssh session from a cloud machine has:
/// real login records hold longer hosts than the short ones above.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const LONG_HOST: &str = "ec2-54-210-167-204.compute-1.amazonaws.com";

/// A host that fills `ut_host` (256 bytes) with no NUL after it.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const FULL_HOST: &str = "node-01234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890";

/// Write the fixture database to `path`: the [`SESSIONS`] as
/// `USER_PROCESS` entries, between a `LOGIN_PROCESS` (a getty) and a
/// `DEAD_PROCESS` (a session that ended), which zsh/watch leaves out.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn write_fixture(path: &Path) {
	fn set(field: &mut [libc::c_char], text: &str) {
		for (slot, &byte) in field.iter_mut().zip(text.as_bytes()) {
			*slot = byte as libc::c_char;
		}
	}
	#[allow(
		clippy::useless_conversion,
		reason = "`ut_tv.tv_sec` is `i32` on x86-64 glibc and `time_t` on aarch64 (libc's `utmpx`)"
	)]
	let entry = |kind: libc::c_short, user: &str, line: &str, host: &str, time: i32| {
		// SAFETY: `utmpx` is plain data; all zeros is a valid entry.
		let mut u: libc::utmpx = unsafe { std::mem::zeroed() };
		u.ut_type = kind;
		u.ut_pid = 4242;
		set(&mut u.ut_user, user);
		set(&mut u.ut_line, line);
		set(&mut u.ut_id, &line[line.len().saturating_sub(4)..]);
		set(&mut u.ut_host, host);
		u.ut_tv.tv_sec = time.into();
		u
	};
	let mut entries = vec![entry(libc::LOGIN_PROCESS, "LOGIN", "tty1", "", 1_699_999_000)];
	for (user, line, host, time) in SESSIONS {
		entries.push(entry(libc::USER_PROCESS, user, line, host, time));
	}
	entries.push(entry(libc::DEAD_PROCESS, "carol", "pts/8", "gone.example", 1_699_999_500));
	let mut bytes = Vec::new();
	for u in &entries {
		// SAFETY: `u` is a live `utmpx`; its bytes are what glibc reads back.
		bytes.extend_from_slice(unsafe {
			std::slice::from_raw_parts(std::ptr::from_ref(u).cast::<u8>(), size_of::<libc::utmpx>())
		});
	}
	std::fs::write(path, bytes).expect("write the login database");
}

/// The shell at `shell` started as zsh (`--emulate zsh`, which obash and
/// zsh 5.9 both take first) with the fixture `db` as the login database,
/// in a user and mount namespace of its own. The fixture is opened before
/// the tmpfs hides what was under `/var/run`.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn in_namespace(shell: &Path, db: &Path) -> Command {
	let shell = std::path::absolute(shell).expect("the current directory");
	let mut cmd = command("unshare");
	cmd.args(["--user", "--map-root-user", "--mount", "/bin/sh", "-c"])
		.arg(
			"exec 3<\"$0\" && mount -t tmpfs tmpfs /var/run && cat <&3 > /var/run/utmp && exec 3<&- \
			 && exec \"$@\"",
		)
		.arg(db)
		.arg(shell)
		.args(["--emulate", "zsh"])
		.env("TZ", "UTC");
	cmd
}

/// Run `script` as `zsh -f -c script` with `cmd`: stdout, stderr, status.
#[cfg(any(target_os = "macos", all(target_os = "linux", target_env = "gnu")))]
fn run(mut cmd: Command, script: &str) -> (String, String, i32) {
	let out = output(cmd.args(["-f", "-c", script]));
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status.code().unwrap_or(-1),
	)
}

/// Whether a user and mount namespace with a tmpfs on `/var/run` can be
/// made here; `Err` with why not.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn namespace_works() -> Result<(), String> {
	let probe = command("unshare")
		.args([
			"--user",
			"--map-root-user",
			"--mount",
			"/bin/sh",
			"-c",
			"mount -t tmpfs tmpfs /var/run",
		])
		.output();
	match probe {
		Ok(out) if out.status.success() => Ok(()),
		Ok(out) => Err(format!(
			"`unshare --user --map-root-user --mount` with a tmpfs on /var/run failed here ({}: {})",
			out.status,
			String::from_utf8_lossy(&out.stderr).trim()
		)),
		Err(err) => Err(format!("`unshare` could not start here ({err})")),
	}
}

/// `script` under obash and under the real zsh, each with the fixture
/// login database, gives the same output and status; obash's output has
/// what `sees` names (the fixture was read: an empty database would compare
/// equal too).
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn same_as_zsh(db: &Path, script: &str, sees: &str) {
	let ours = run(in_namespace(Path::new(obash_support::obash_path()), db), script);
	assert!(ours.0.contains(sees), "{script}: no {sees:?} in {ours:?}");
	let want = run(in_namespace(&zsh_oracle::path(), db), script);
	assert_eq!(ours, want, "{script}");
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn zsh_mod_watch_log_matches_zsh() {
	if !zsh_oracle::exists() {
		return;
	}
	if let Err(why) = namespace_works() {
		zsh_oracle::uncompared(&format!("{why}, so no `log` of a login database was compared"));
		return;
	}
	let dir = tempfile::tempdir().expect("a directory for the fixture");
	let db = dir.path().join("utmp");
	write_fixture(&db);
	same_as_zsh(
		&db,
		"zmodload zsh/watch; log; echo $?; watch=(all); log; echo $?",
		"alice has logged on pts/7 from host.",
	);
	same_as_zsh(
		&db,
		"zmodload zsh/watch; watch=(all); WATCHFMT='%n|%a|%l|%m|%M|%T|%t|%W|%D|%w|%D{%Y \
		 %H:%M:%S}|%(m.remote.local)|%F{red}%f'; log",
		"alice|logged on|pts/7|host|host.example|",
	);
	same_as_zsh(
		&db,
		"zmodload zsh/watch; watch=(all); WATCHFMT='%n|%M|%m|%l'; log",
		"dave|ec2-54-210-167-204.compute-1.amazonaws.com|ec2-54-210-167-204|pts/9",
	);
	same_as_zsh(
		&db,
		"zmodload zsh/watch; watch=(erin); WATCHFMT='%n|%M|%l'; log",
		&format!("erin|{FULL_HOST}|pts/10"),
	);
	same_as_zsh(
		&db,
		"zmodload zsh/watch; watch=(notme); log; watch=(alice); log; watch=(nosuchuser); log; print \
		 end",
		"end",
	);
}

/// The shell at `shell` started as zsh, as the Linux test starts it, with
/// the machine's own login database.
#[cfg(target_os = "macos")]
fn on_this_machine(shell: &Path) -> Command {
	let mut cmd = command(shell);
	cmd.args(["--emulate", "zsh"]).env("TZ", "UTC");
	cmd
}

/// The machine's login database: the users of its sessions as `who -q`
/// lists them, the sessions obash's own `log` lists (`zsh/watch` over
/// `getutxent`), and the database file's modification time. Two readings
/// that differ saw a login or a logout. `who -q` lists every
/// `USER_PROCESS` entry, as obash reads them, where plain `who` drops one
/// whose `/dev/<line>` it cannot stat (`shell_cmds` `who.c`: `quick` against
/// `ttystat`). A `who -q` that cannot start, does not end with success or
/// does not count its users (`# users = N`), an obash `log` that does not
/// end with success and nothing on stderr, or a file whose metadata cannot
/// be read, read nothing: an error, never an empty database.
#[cfg(target_os = "macos")]
fn database() -> Result<(Vec<String>, String, std::time::SystemTime), String> {
	let out = command("/usr/bin/who")
		.arg("-q")
		.output()
		.map_err(|err| format!("`who -q` could not start here ({err})"))?;
	let text = String::from_utf8_lossy(&out.stdout);
	if !out.status.success() {
		return Err(format!(
			"`who -q` ended {}: {}",
			out.status,
			String::from_utf8_lossy(&out.stderr).trim()
		));
	}
	let users: Vec<String> = text
		.lines()
		.filter(|l| !l.starts_with('#'))
		.flat_map(str::split_whitespace)
		.map(str::to_owned)
		.collect();
	if !text
		.lines()
		.any(|l| l == format!("# users = {}", users.len()))
	{
		return Err(format!(
			"`who -q` does not count the {} user(s) it lists: {text:?}",
			users.len()
		));
	}
	let (logged, stderr, code) = run(
		on_this_machine(Path::new(obash_support::obash_path())),
		"zmodload zsh/watch; watch=(all); log",
	);
	if code != 0 || !stderr.is_empty() {
		return Err(format!("obash's `log` ended {code}: {stderr:?}"));
	}
	let changed = std::fs::metadata("/var/run/utmpx")
		.and_then(|m| m.modified())
		.map_err(|err| format!("/var/run/utmpx could not be read ({err})"))?;
	Ok((users, logged, changed))
}

/// macOS: the machine's own sessions, which the scripts of the Linux test
/// compare where a session's user is in obash's output (an empty database
/// would compare equal too). obash and the real zsh read the database one
/// after the other, between two readings of it: where a login or logout
/// came between those, both shells may be right and differ, so the script
/// runs again, at most three times. Whether the database is empty is
/// decided the same way, only by two readings that agree, so a login
/// between `who -q` and obash's own reading is retried, not taken for a
/// disagreement. A reading that fails, or a database that never held still,
/// is a broken fixture and fails the test; only a machine whose database
/// holds no session in two agreeing readings compares nothing, and says so.
#[cfg(target_os = "macos")]
#[test]
fn zsh_mod_watch_log_matches_zsh() {
	if !zsh_oracle::exists() {
		return;
	}
	let scripts = |user: &str| {
		[
			(
				"zmodload zsh/watch; log; echo $?; watch=(all); log; echo $?".to_owned(),
				format!("{user} has logged on "),
			),
			(
				"zmodload zsh/watch; watch=(all); WATCHFMT='%n|%a|%l|%m|%M|%T|%t|%W|%D|%w|%D{%Y \
				 %H:%M:%S}|%(m.remote.local)|%F{red}%f'; log"
					.to_owned(),
				format!("{user}|logged on|"),
			),
			(
				format!(
					"zmodload zsh/watch; watch=(notme); log; watch=({user}); log; watch=(nosuchuser); \
					 log; print end"
				),
				"end".to_owned(),
			),
		]
	};
	'script: for i in 0..3 {
		for _ in 0..3 {
			let before = database().unwrap_or_else(|why| panic!("{why}"));
			let Some(user) = before.0.first().cloned() else {
				let after = database()
					.unwrap_or_else(|why| panic!("the second reading of the login database: {why}"));
				if after != before {
					continue;
				}
				// Only where obash sees no session either is the database empty.
				assert!(
					before.1.trim().is_empty(),
					"`who -q` lists no session where obash's own `log` lists, twice: {:?}",
					before.1
				);
				zsh_oracle::uncompared(
					"the machine's login database holds no session, so no `log` of a login database \
					 was compared",
				);
				return;
			};
			let (script, sees) = &scripts(&user)[i];
			let ours = run(on_this_machine(Path::new(obash_support::obash_path())), script);
			let want = run(on_this_machine(&zsh_oracle::path()), script);
			let after = database()
				.unwrap_or_else(|why| panic!("the second reading of the login database: {why}"));
			if after != before {
				continue;
			}
			assert!(ours.0.contains(sees.as_str()), "{script}: no {sees:?} in {ours:?}");
			assert_eq!(ours, want, "{script}");
			continue 'script;
		}
		panic!("the machine's login database changed during each of three runs of script {i}");
	}
}

/// The fixture is glibc's utmpx layout on Linux, and macOS reads its own
/// database; elsewhere nothing is compared, and the test says so.
#[cfg(not(any(target_os = "macos", all(target_os = "linux", target_env = "gnu"))))]
#[test]
fn zsh_mod_watch_log_matches_zsh() {
	zsh_oracle::uncompared("no login database to compare `log` on here");
}
