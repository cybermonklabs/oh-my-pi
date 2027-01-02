//! zsh's `time` report prints the resource usage of the timed programs
//! (`printtime`, jobs.c:733-959: `%M` is `ru_maxrss / 1024`, `%F %R %I %O` the
//! fault and block counts), each program's own: on Linux the engine runs a
//! timed external under a measuring helper, as a `vfork` child shares the
//! host's pages; on macOS `posix_spawn` starts it with counts of its own. A
//! zpty command's externals start through its session leader, which reports the
//! counts of each one it reaps, so no count holds the host's pages. `time`
//! alone reports the shell's process and its children, each line from one
//! `getrusage` call; for the engine that process is the host, not a forked zsh.
//! Through the obash binary run as `zsh`. Expected output from `/bin/zsh -f -c
//! SCRIPT` 5.9: the rows print 0 or 1 for a range check that holds for zsh's
//! own counts (Linux: dd of a 30 MiB buffer: `%M` 31 and `%R` about 7800;
//! `/bin/true`: `%M` 1 and `%R` about 103; 8 MiB written with `fsync`: `%O`
//! 16384). Before this change the engine printed 0 for every such field; the
//! checks zsh and a 0 both pass are each row's controls. `%M` is in MiB on
//! Linux and in KiB on macOS (whose `ru_maxrss` counts bytes); macOS pages are
//! up to 16 KiB, so its `%R` counts are up to four times smaller. The block
//! count row is Linux's.

#![cfg(any(target_os = "linux", target_os = "macos"))]

mod obash_support;

use std::os::unix::process::CommandExt;
#[cfg(target_os = "linux")]
use std::{ffi::CString, os::unix::ffi::OsStrExt};

use crate::obash_support::{obash, output};

/// `%M` per MiB: zsh prints `ru_maxrss / 1024`.
const M: u32 = if cfg!(target_os = "macos") { 1024 } else { 1 };
/// The least `%R` of dd's 30 MiB buffer: 7680 pages of 4 KiB, 1920 of
/// 16 KiB.
const R: u32 = if cfg!(target_os = "macos") {
	1000
} else {
	5000
};

/// A new directory on a disk: the temporary directory's, or the current
/// directory's where that is a `tmpfs` (which counts no blocks; Linux).
#[cfg(not(target_os = "linux"))]
fn disk_dir() -> tempfile::TempDir {
	tempfile::tempdir().expect("temp dir")
}

/// As above.
#[cfg(target_os = "linux")]
fn disk_dir() -> tempfile::TempDir {
	let dir = tempfile::tempdir().expect("temp dir");
	let path = CString::new(dir.path().as_os_str().as_bytes()).expect("a path without NUL");
	let mut fs = std::mem::MaybeUninit::<libc::statfs>::zeroed();
	// SAFETY: a valid path and a buffer for one `statfs`.
	let tmpfs = unsafe { libc::statfs(path.as_ptr(), fs.as_mut_ptr()) } == 0
		// SAFETY: `statfs` succeeded, so it filled the buffer.
		&& unsafe { fs.assume_init() }.f_type == libc::TMPFS_MAGIC;
	if tmpfs {
		tempfile::tempdir_in(".").expect("temp dir")
	} else {
		dir
	}
}

/// Run `script` as `zsh -f -c script` with `D` a new directory on a disk
/// (block counts need one), `M` and `R` as above, and check its stdout, no
/// stderr and status 0.
fn check(script: &str, stdout: &str) {
	let dir = disk_dir();
	let mut cmd = obash();
	cmd.arg0("zsh")
		.args(["-f", "-c", script])
		.env("D", dir.path())
		.env("M", M.to_string())
		.env("R", R.to_string());
	let out = output(&mut cmd);
	let status = out.status.code();
	let (out, err) = (String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
	assert_eq!(out, stdout, "stdout of {script}; stderr {err:?}");
	assert_eq!(err, "", "stderr of {script}");
	assert_eq!(status, Some(0), "status of {script}");
}

/// A timed external's own peak resident set, faults and blocks: dd's 30 MiB
/// buffer (`%M` at least 30 MiB, `%R` of that order, few major faults and
/// blocks read), `/bin/true` (`%M` at most 4 MiB, some `%R`), and (Linux)
/// 8 MiB dd writes with `fsync` (`%O` of that order).
#[test]
fn zsh_time_reports_each_programs_own_usage() {
	let linux = cfg!(target_os = "linux");
	let write = if linux {
		"z=( $( { time dd if=/dev/zero of=$D/f bs=1048576 count=8 conv=fsync 2>/dev/null; } 2>&1 ) )
print write $(( z[5] >= 8192 && z[5] <= 65536 ))"
	} else {
		""
	};
	let script = format!(
		"TIMEFMT='%M %R %F %I %O'
x=( $( {{ time dd if=/dev/zero of=/dev/null bs=31457280 count=1 2>/dev/null; }} 2>&1 ) )
y=( $( {{ time /bin/true; }} 2>&1 ) )
print dd $(( x[1] >= 30 * M )) $(( x[2] >= R && x[2] <= 50000 )) $(( x[3] <= 100 )) $(( x[4] <= \
		 1000 ))
print true $(( y[1] <= 4 * M )) $(( y[2] > 0 && y[2] < 5000 ))
{write}"
	);
	let stdout = if linux {
		"dd 1 1 1 1\ntrue 1 1\nwrite 1\n"
	} else {
		"dd 1 1 1 1\ntrue 1 1\n"
	};
	check(&script, stdout);
}

/// The same in a zpty command, whose externals start through its session
/// leader: dd's `%M` and `%R`, and `/bin/true`'s `%M` at most 4 MiB (not
/// the host's peak) and some `%R`.
#[test]
fn zsh_time_in_a_zpty_command_reports_each_programs_own_usage() {
	check(
		"zmodload zsh/zpty
zpty z 'TIMEFMT=\"%M %R\"; time dd if=/dev/zero of=/dev/null bs=31457280 count=1 2>/dev/null; time \
		 /bin/true; print END'
zpty -r z out '*END*'
set -- ${=${out//$'\\r'/}}
print $(( $1 >= 30 * M )) $(( $2 >= R && $2 <= 50000 )) $(( $3 <= 4 * M )) $(( $4 > 0 && $4 < 5000 \
		 )) $5
zpty -d z",
		"1 1 1 1 END\n",
	);
}

/// After `trap '' CHLD WINCH` a program starts with both at their
/// defaults, as zsh's `settrap` leaves them in its process (it handles
/// `CHLD` itself), so `time` still measures `/bin/true` (`%M` at most 4,
/// not the host's peak), and the program's ignored set (`SigIgn`) lacks
/// `CHLD` (bit 16) and `WINCH` (bit 27). Control: `USR2` (bit 11), which
/// it inherits ignored.
#[test]
fn zsh_time_measures_a_program_after_chld_is_ignored() {
	check(
		"trap '' CHLD WINCH USR2
TIMEFMT='%M'
{ time /bin/true; } 2>$D/t
awk '/SigIgn/ {print $2}' /proc/self/status >$D/s
m=$(<$D/s)
print $(( $(<$D/t) <= 4 )) $(( (16#$m >> 16) & 1 )) $(( (16#$m >> 27) & 1 )) $(( (16#$m >> 11) & 1 \
		 ))",
		"1 0 0 1\n",
	);
}

/// A timed program's `%U %S` are its own, not those of a background job the
/// host reaped meanwhile: python burning 0.3 s of CPU while `/bin/sleep .8`
/// runs, under 200 ms together. Control: the busy python timed itself, at
/// least 250 ms.
#[test]
fn zsh_time_reports_the_programs_own_cpu_times() {
	check(
		"TIMEFMT='%mU %mS'
python3 -c 'from time import process_time; end=process_time()+0.3
while process_time()<end: pass' &
{ time /bin/sleep .8; } 2>$D/t
wait
{ time python3 -c 'from time import process_time; end=process_time()+0.3
while process_time()<end: pass'; } 2>$D/u
t=( ${$(<$D/t)//ms} ) u=( ${$(<$D/u)//ms} )
print $(( t[1] + t[2] < 200 )) $(( u[1] + u[2] >= 250 ))",
		"1 1\n",
	);
}

/// `time` alone: the shell's line (`%M` and `%R` of the process) and its
/// children's (`%R` after `/bin/true` ran), each from one `getrusage`.
#[test]
fn zsh_time_alone_reports_the_shells_and_its_childrens_usage() {
	check(
		"/bin/true
TIMEFMT='%J %M %R'
{ time; } 2>$D/s
s=( $(<$D/s) )
print ${s[1]} $(( s[2] > 0 )) $(( s[3] > 0 )) ${s[4]} $(( s[6] > 0 ))",
		"shell 1 1 children 1\n",
	);
}
