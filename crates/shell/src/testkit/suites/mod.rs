//! Engine behavior suites driven through the testkit host.

use std::path::{Path, PathBuf};

use crate::{
	bash::{ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init, run_script},
};

/// Run `src` in zsh mode on `host` and return `(stdout, stderr, status)`.
fn zsh_on(host: FakeHost, src: &str) -> (String, String, i32) {
	let (out, err, status) = zsh_raw_on(host, src);
	(String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned(), status)
}

/// [`zsh_on`] with the output bytes as they are.
fn zsh_raw_on(host: FakeHost, src: &str) -> (Vec<u8>, Vec<u8>, i32) {
	let init = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	let mut rig = Rig::new(host, init);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(rig.host.stdout.bytes(), rig.host.stderr.bytes(), status)
}

/// [`zsh`] with the output bytes as they are.
fn zsh_raw(src: &str) -> (Vec<u8>, Vec<u8>, i32) {
	zsh_raw_on(FakeHost::new(), src)
}

/// Run `src` in zsh mode on a fresh [`FakeHost`].
fn zsh(src: &str) -> (String, String, i32) {
	zsh_on(FakeHost::new(), src)
}

/// Run `src` in zsh mode on a [`FakeHost`] backed by an empty [`MemFs`].
fn zsh_mem(src: &str) -> (String, String, i32) {
	zsh_on(FakeHost::new().with_fs(MemFs::new()), src)
}

/// Run `src` in default bash mode on a fresh [`FakeHost`].
fn run(src: &str) -> (String, String, i32) {
	let out = run_script(FakeHost::new(), src.as_bytes(), &[], Fault::None);
	(
		String::from_utf8_lossy(&out.stdout).into_owned(),
		String::from_utf8_lossy(&out.stderr).into_owned(),
		out.status,
	)
}

/// The testkit fixture directory `sub` (`events`, `skeleton`): under the
/// crate root for Cargo, the workspace-relative runfile for Bazel.
fn fixtures(sub: &str) -> PathBuf {
	let manifest = Path::new("src/testkit/fixtures").join(sub);
	if manifest.is_dir() {
		return manifest;
	}
	Path::new("crates/shell/src/testkit/fixtures").join(sub)
}

/// The C library's `strsignal` text for `sig`, which bash prints for a job
/// a signal ended (`j_strsignal`): glibc's `Killed`, Darwin's `Killed: 9`.
/// Copied out under a lock, as the next call may overwrite it (Darwin
/// formats into a buffer). Windows has no `strsignal`.
#[cfg(unix)]
fn strsignal(sig: libc::c_int) -> String {
	static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
	let _held = LOCK
		.lock()
		.unwrap_or_else(std::sync::PoisonError::into_inner);
	// SAFETY: strsignal returns null or a NUL-terminated string, which the
	// next call may overwrite: it is copied out under the lock.
	let text = unsafe { libc::strsignal(sig) };
	assert!(!text.is_null(), "strsignal({sig}) returned null");
	// SAFETY: a NUL-terminated string, read before the lock is released.
	unsafe { std::ffi::CStr::from_ptr(text) }
		.to_string_lossy()
		.into_owned()
}

mod bang_pid;
mod cancel_latency;
mod cancel_traps;
mod control;
mod coproc_jobs;
mod empty_name;
mod errexit;
mod events;
mod executor;
mod exits_taken_in;
mod expand;
mod getopts;
mod glob_replay;
mod host_hooks;
mod input_limit;
mod interactive_builtins;
mod jobs;
mod kill;
mod lineage;
mod mem_fds;
mod modes;
mod nested_shell;
mod orphan_jobs;
mod pid_signal_subshell;
mod procsub;
mod prompt_status;
mod read_timeout;
mod restore_fidelity;
mod skeleton;
mod startup_vars;
mod stdin_script;
mod test_chain_depth;
mod tool_profile;
mod trace;
mod trap;
mod vars;
mod vpid_ceiling;
mod windows_platform;
mod zsh_builtins;
mod zsh_commands_replay;
mod zsh_compctl;
mod zsh_cond;
mod zsh_history;
mod zsh_jobs;
mod zsh_mod_attr;
mod zsh_mod_cap;
mod zsh_mod_curses;
mod zsh_mod_datetime;
mod zsh_mod_example;
mod zsh_mod_files;
mod zsh_mod_mapfile;
mod zsh_mod_mathfunc;
mod zsh_mod_net;
mod zsh_mod_p10k;
mod zsh_mod_pcre;
mod zsh_mod_private;
mod zsh_mod_regex;
mod zsh_mod_rlimits;
mod zsh_mod_sched;
mod zsh_mod_stat;
mod zsh_mod_system;
mod zsh_mod_terminfo;
mod zsh_mod_watch;
mod zsh_mod_zftp;
mod zsh_mod_zmodload;
mod zsh_mod_zprof;
mod zsh_mod_zpty;
mod zsh_mod_zselect;
mod zsh_mod_zutil;
mod zsh_nameddir_replay;
mod zsh_parity;
mod zsh_prompt_names;
mod zsh_zcompile;
