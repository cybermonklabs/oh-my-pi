//! zsh on a Windows engine reads an MSYS drive alias (`/t/x`, `/mnt/t/x`)
//! as the drive it names (`T:/x`) in `cd` (the operand, `$cdpath` entries
//! and `CDABLE_VARS` values) and in the `$commands` table, as its `$PATH`
//! search does (`probe::candidates`). Before, `cd /t/x` put the working
//! directory's drive in front (`C:/t/x`), and the table listed `/t/x` as
//! written: over the test file system, which has no alias, a `$PATH`
//! directory spelled as an alias gave `$commands` none of its commands
//! while `=ls` found them. The engine keeps such a directory in its drive
//! spelling (`$PWD` is `T:/x`), as it keeps `cd T:/x`.

use bstr::BString;

use crate::{
	bash::{EngineConfig, ModeId, Platform, Script, ShellInit},
	testkit::{FakeHost, Fault, MemFs, Rig},
};

/// Run `src` as zsh on a `platform` engine over [`world`], in `C:/home` on
/// Windows and `/home` elsewhere (`$HOME` the same); stdout and stderr.
fn zsh_on(platform: Platform, src: &str) -> (String, String) {
	let home = if platform == Platform::Windows {
		"C:/home"
	} else {
		"/home"
	};
	let init = ShellInit {
		mode: ModeId::Zsh,
		argv0: "zsh".into(),
		env: vec![(BString::from("HOME"), BString::from(home))],
		cwd: BString::from(home),
		..ShellInit::default()
	};
	let cfg = EngineConfig { platform, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new().with_fs(world(platform)), init, cfg);
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
	)
}

/// For a Windows engine drive `T:` with `work/sub` and the executables
/// `top` and `bin/ls`, and drive `C:` with the home directory, `tree/x` and
/// an executable `tools/tr`; for a Linux engine `/t/work/sub`, `/t/bin/ls`
/// and `/home`.
fn world(platform: Platform) -> MemFs {
	let fs = MemFs::new();
	let (dirs, files): (&[&str], &[&str]) = if platform == Platform::Windows {
		(&["T:/work/sub", "C:/home", "C:/tree/x"], &["T:/top", "T:/bin/ls", "C:/tools/tr"])
	} else {
		(&["/t/work/sub", "/home"], &["/t/bin/ls"])
	};
	for dir in dirs {
		fs.add_dir(dir);
	}
	for file in files {
		fs.add_file(file, b"", 0o755);
	}
	fs
}

/// `cd` through a `$cdpath` entry spelled as an alias, to an alias, to its
/// `/mnt` form, to a drive root, with `..`, physically through a drive root
/// in `$cdpath`, and through a `CDABLE_VARS` value spelled as an alias
/// (with default options a shell that is not interactive prints no
/// directory it found through `$cdpath` or `CDABLE_VARS`).
const CD: &str = "cdpath=(/t/work); cd sub && print -r -- $PWD
cd /t/work/sub && print -r -- $PWD
cd /mnt/t/work && print -r -- $PWD
cd /t && print -r -- $PWD
cd /t/work/sub/.. && print -r -- $PWD
cdpath=(/t); cd -P work && print -r -- $PWD
cdpath=(); setopt cdable_vars; drive=/t/work; cd drive/sub && print -r -- $PWD
";

/// On Windows each `cd` reaches drive `T:`.
#[test]
fn zsh_cd_reads_an_msys_drive_alias_as_its_drive() {
	assert_eq!(
		zsh_on(Platform::Windows, CD),
		(
			"T:/work/sub\nT:/work/sub\nT:/work\nT:/\nT:/work\nT:/work\nT:/work/sub\n".to_owned(),
			String::new()
		)
	);
}

/// Control: a root-relative name that is no alias stays on the working
/// directory's drive on Windows, and off Windows `/t` is a directory.
#[test]
fn zsh_cd_keeps_other_names_as_before() {
	assert_eq!(
		zsh_on(Platform::Windows, "cd /tree/x && print -r -- $PWD"),
		("C:/tree/x\n".to_owned(), String::new())
	);
	assert_eq!(
		zsh_on(Platform::Linux, CD),
		(
			"/t/work/sub\n/t/work/sub\n/t\n/t/work\n/t/work\n/t/work/sub\n".to_owned(),
			"zsh:cd:3: no such file or directory: /mnt/t/work\n".to_owned()
		)
	);
}

/// On Windows a `$PATH` directory spelled as an alias (also with a
/// trailing `/`, its `/mnt` form or a drive root) fills the command table
/// with what the `$PATH` search finds there, spelled as the search spells
/// it (`=NAME` in a shell of its own, with an empty table), with and
/// without `HASH_EXECUTABLES_ONLY`.
#[test]
fn zsh_commands_reads_an_msys_drive_alias_in_path() {
	for (dir, name, found) in [
		("/t/bin", "ls", "T:/bin/ls"),
		("/t/bin/", "ls", "T:/bin/ls"),
		("/mnt/t/bin", "ls", "T:/bin/ls"),
		("/t", "top", "T:/top"),
	] {
		let want = (format!("{found}\n"), String::new());
		let search = format!("PATH={dir}; print -r -- ={name}");
		assert_eq!(zsh_on(Platform::Windows, &search), want, "{search}");
		for opt in ["no_hash_executables_only", "hash_executables_only"] {
			let fill = format!("setopt {opt}; PATH={dir}; print -r -- $commands[{name}]");
			assert_eq!(zsh_on(Platform::Windows, &fill), want, "{fill}");
		}
	}
}

/// Control: a drive path in `$PATH` on Windows, and `/t/bin` off Windows,
/// fill the table as before.
#[test]
fn zsh_commands_keeps_other_path_directories_as_before() {
	assert_eq!(
		zsh_on(Platform::Windows, "PATH=C:/tools; print -r -- ${#commands} $commands[tr] =tr"),
		("1 C:/tools/tr C:/tools/tr\n".to_owned(), String::new())
	);
	assert_eq!(
		zsh_on(Platform::Linux, "PATH=/t/bin; print -r -- ${#commands} $commands[ls] =ls"),
		("1 /t/bin/ls /t/bin/ls\n".to_owned(), String::new())
	);
}
