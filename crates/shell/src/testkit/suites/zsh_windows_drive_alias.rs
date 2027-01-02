//! zsh on a Windows engine reads an MSYS drive alias (`/t/x`, `/mnt/t/x`)
//! as the drive it names (`T:/x`) in `cd` and in the `$commands` table, as
//! the engine does wherever it makes a name absolute (`msys_drive_path`)
//! and as its `$PATH` search does. Before, `cd /t/x` put the working
//! directory's drive in front (`C:/t/x`) and failed, and the table listed
//! `/t/x` as written, so a `$PATH` directory spelled as an alias gave
//! `$commands` none of its commands while `=ls` found them. The engine
//! keeps a Windows directory in its drive spelling (`$PWD` is `T:/x`), as
//! it does for every Windows path.

use bstr::BString;

use crate::{
	bash::{EngineConfig, ModeId, Platform, Script, ShellInit},
	testkit::{FakeHost, Fault, MemFs, Rig},
};

/// Run `src` as zsh on a `platform` engine over `fs`, in `C:/home` on
/// Windows and `/home` elsewhere (`$HOME` the same); stdout and stderr.
fn zsh_on(platform: Platform, fs: &MemFs, src: &str) -> (String, String) {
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
	let mut rig = Rig::with_config(FakeHost::new().with_fs(fs.clone()), init, cfg);
	rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
	)
}

/// Drive `T:` with `work/sub` and an executable `bin/ls`, drive `C:` with
/// the home directory, `tree/x` and an executable `tools/tr`, and on the
/// `/` root `/t/work/sub`, `/t/bin/ls` and `/home` for a Linux engine.
fn world() -> MemFs {
	let fs = MemFs::new();
	for dir in ["T:/work/sub", "C:/home", "C:/tree/x", "/t/work/sub", "/home"] {
		fs.add_dir(dir);
	}
	for file in ["T:/bin/ls", "C:/tools/tr", "/t/bin/ls"] {
		fs.add_file(file, b"", 0o755);
	}
	fs
}

/// `cd` to an alias, to its `/mnt` form, to a drive root, with `..`, and
/// through a `$cdpath` entry spelled as an alias (zsh prints a directory
/// it found through `$cdpath`).
const CD: &str = "cdpath=(/t/work); cd sub && print -r -- $PWD
cd /t/work/sub && print -r -- $PWD
cd /mnt/t/work && print -r -- $PWD
cd /t && print -r -- $PWD
cd /t/work/sub/.. && print -r -- $PWD
";

/// On Windows each `cd` reaches drive `T:`.
#[test]
fn zsh_cd_reads_an_msys_drive_alias_as_its_drive() {
	assert_eq!(
		zsh_on(Platform::Windows, &world(), CD),
		("T:/work/sub\nT:/work/sub\nT:/work/sub\nT:/work\nT:/\nT:/work\n".to_owned(), String::new())
	);
}

/// Control: a root-relative name that is no alias stays on the working
/// directory's drive on Windows, and off Windows `/t` is a directory.
#[test]
fn zsh_cd_keeps_other_names_as_before() {
	assert_eq!(
		zsh_on(Platform::Windows, &world(), "cd /tree/x && print -r -- $PWD"),
		("C:/tree/x\n".to_owned(), String::new())
	);
	assert_eq!(
		zsh_on(Platform::Linux, &world(), CD),
		(
			"/t/work/sub\n/t/work/sub\n/t/work/sub\n".to_owned(),
			"zsh:cd:3: no such file or directory: /mnt/t/work\n".to_owned()
		)
	);
}

/// On Windows a `$PATH` directory spelled as an alias fills the command
/// table with what the `$PATH` search finds there, in the same spelling.
#[test]
fn zsh_commands_reads_an_msys_drive_alias_in_path() {
	assert_eq!(
		zsh_on(
			Platform::Windows,
			&world(),
			"PATH=/t/bin; print -r -- ${#commands} $commands[ls] =ls"
		),
		("1 T:/bin/ls T:/bin/ls\n".to_owned(), String::new())
	);
}

/// Control: a drive path in `$PATH` on Windows, and `/t/bin` off Windows,
/// fill the table as before.
#[test]
fn zsh_commands_keeps_other_path_directories_as_before() {
	assert_eq!(
		zsh_on(
			Platform::Windows,
			&world(),
			"PATH=C:/tools; print -r -- ${#commands} $commands[tr] =tr"
		),
		("1 C:/tools/tr C:/tools/tr\n".to_owned(), String::new())
	);
	assert_eq!(
		zsh_on(Platform::Linux, &world(), "PATH=/t/bin; print -r -- ${#commands} $commands[ls] =ls"),
		("1 /t/bin/ls /t/bin/ls\n".to_owned(), String::new())
	);
}
