//! Path lookup on the testkit's in-memory file system ([`MemFs`]) as a
//! kernel does it. The shell joins a relative name to its directory as
//! spelled (`./a` in `/tmp/wd` reaches the file system as `/tmp/wd/./a`),
//! so a `.` or empty component names the directory reached so far, `..`
//! its physical parent (the root's is the root; after a symbolic link, the
//! parent of the link's target), a trailing `/` needs a directory, and a
//! symbolic link before the last component is followed.
//!
//! Each script runs in `/tmp/wd` after its setup. The expected output is
//! bash 5.3.0's (`bash --norc --noprofile -c`; 5.3.15 gives the same) and zsh
//! 5.9's (`zsh -f -c`), run in a real directory seen as `/tmp/wd` after the
//! same setup. Each test has a control: the same operations on plain paths.

use std::io;

use bstr::{BStr, BString};

use crate::{
	bash::{EngineConfig, Fs, FsPoll, ModeId, Platform, Script, ShellInit},
	testkit::{FakeHost, Fault, MemFs, Rig},
};

/// What a setup puts under `/tmp/wd`.
pub(super) enum Item {
	Dir(&'static str),
	File(&'static str, &'static str),
	/// A FIFO ([`MemFs::add_file`] with `S_IFIFO`; at the join a regular
	/// file).
	Fifo(&'static str),
	/// A FIFO no one may write (mode `0444`).
	ReadOnlyFifo(&'static str),
	/// A symbolic link and its target.
	Link(&'static str, &'static str),
}

use Item::{Dir, Fifo, File, Link, ReadOnlyFifo};

/// A [`MemFs`] with `/tmp/wd` and `setup` under it (a link's directory
/// first).
fn fs_with(setup: &[Item]) -> MemFs {
	let mut fs = MemFs::new();
	fs.add_dir("/tmp/wd");
	for item in setup {
		match *item {
			Dir(path) => fs.add_dir(&format!("/tmp/wd/{path}")),
			File(path, text) => fs.add_file(&format!("/tmp/wd/{path}"), text.as_bytes(), 0o644),
			Fifo(path) => fs.add_file(&format!("/tmp/wd/{path}"), b"", 0o010_644),
			ReadOnlyFifo(path) => fs.add_file(&format!("/tmp/wd/{path}"), b"", 0o010_444),
			Link(path, target) => {
				now(fs.symlink(BStr::new(target), BStr::new(&format!("/tmp/wd/{path}"))))
					.expect("the setup makes the link");
			},
		}
	}
	fs
}

/// Run `src` as `bash -c` or `zsh -f -c` (`mode`) in `/tmp/wd` on `fs`,
/// with an engine configured by `cfg`: stdout, stderr, status.
fn run_in(fs: MemFs, mode: ModeId, cfg: EngineConfig, src: &str) -> (String, String, i32) {
	let init = ShellInit {
		mode,
		argv0: if mode == ModeId::Zsh { "zsh" } else { "bash" }.into(),
		cwd: BString::from("/tmp/wd"),
		env: vec![(BString::from("PATH"), BString::from("/usr/bin:/bin"))],
		..ShellInit::default()
	};
	let mut rig = Rig::with_config(FakeHost::new().with_fs(fs), init, cfg);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// Run `src` as `bash -c` in `/tmp/wd` after `setup`.
pub(super) fn bash(setup: &[Item], src: &str) -> (String, String, i32) {
	run_in(fs_with(setup), ModeId::Bash, EngineConfig::default(), src)
}

/// Run `src` as `zsh -f -c` in `/tmp/wd` after `setup`.
pub(super) fn zsh(setup: &[Item], src: &str) -> (String, String, i32) {
	run_in(fs_with(setup), ModeId::Zsh, EngineConfig::default(), src)
}

/// The answer of an operation that answers at once ([`MemFs::new`], and
/// the operating system's for a file that is no FIFO).
fn now<T>(answer: FsPoll<T>) -> io::Result<T> {
	match answer {
		FsPoll::Ready(res) => res,
		FsPoll::Pending(_) => panic!("the operation answers at once"),
	}
}

/// The error kind of an operation, or `Ok`.
fn kind<T>(answer: FsPoll<T>) -> Result<(), io::ErrorKind> {
	now(answer).map(drop).map_err(|error| error.kind())
}

fn p(path: &str) -> &BStr {
	BStr::new(path)
}

/// `./a`, `././a` and `sub/./g` name what `a` and `sub/g` name: for a
/// redirection, `$(< …)`, `source`, `test`, and zsh's `cd`.
#[test]
fn a_dot_component_names_the_directory_reached() {
	let setup = [File("sub/g", "G")];
	assert_eq!(
		bash(
			&setup,
			"echo x > ./a; echo $(< ./a) $(< ././a) $(< $PWD/./a)
echo 1 > ./f; echo 2 >> ././f; echo $(< f)
echo 'echo sourced $1' > ./s; . ./s one; source ././s two
[[ -e ./sub/g ]] && echo e1; [ -f sub/./g ] && echo e2; test -d ./sub/. && echo e3; [[ -e ./nope \
			 ]] || echo n1",
		),
		("x x x\n1 2\nsourced one\nsourced two\ne1\ne2\ne3\nn1\n".into(), String::new(), 0)
	);
	assert_eq!(
		zsh(
			&setup,
			"print -n x > ./a; print -r -- $(<./a) $(<././a); [[ -f ./sub/./g ]] && print f; cd \
			 ./sub/.; print -r -- $PWD $(<./g)",
		),
		("x x\nf\n/tmp/wd/sub G\n".into(), String::new(), 0)
	);
	// Control: the same without `.`.
	assert_eq!(
		bash(
			&setup,
			"echo x > a; echo $(< a) $(< $PWD/a)
echo 'echo sourced $1' > s; . s one; source $PWD/s two
[[ -e sub/g ]] && echo e1; [ -d sub ] && echo e2",
		),
		("x x\nsourced one\nsourced two\ne1\ne2\n".into(), String::new(), 0)
	);
}

/// In `/`, `./srclib` is `/./srclib`, which names `/srclib`; so do a `.`
/// right after the root and `.` components inside a path (`/tmp/./wd/./a`).
/// bash 5.3.0 measured as root in a container (it makes `/srclib`), zsh 5.9
/// in its container.
#[test]
fn a_dot_after_the_root_names_the_root() {
	let setup = [File("a", "A")];
	let want = |word: &str| {
		(
			format!("sourced one\nsourced two\nsourced three\n{word} sourced $1 A\n/tmp/wd\nf\n"),
			String::new(),
			0,
		)
	};
	let dotted = "cd /; echo 'echo sourced $1' > ./srclib; . ./srclib one; source ./srclib two; . \
	              /./srclib three; echo $(< /./srclib) $(< /tmp/./wd/./a); cd /tmp/./wd/.; pwd; [[ \
	              -f /./tmp/././wd/a ]] && echo f";
	assert_eq!(bash(&setup, dotted), want("echo"));
	assert_eq!(
		zsh(
			&setup,
			"cd /; print -r -- 'print sourced $1' >| ./tmp/wd/srclib; . ./tmp/wd/srclib one; source \
			 ./tmp/wd/srclib two; . /./tmp/wd/srclib three; print -r -- $(</./tmp/wd/srclib) \
			 $(</tmp/./wd/./a); cd /tmp/./wd/.; pwd; [[ -f /./tmp/././wd/a ]] && print f"
		),
		want("print")
	);
	// Control: the same without `.`.
	assert_eq!(
		bash(
			&setup,
			"cd /; echo 'echo sourced $1' > srclib; . /srclib one; source /srclib two; . /srclib \
			 three; echo $(< /srclib) $(< /tmp/wd/a); cd /tmp/wd; pwd; [[ -f /tmp/wd/a ]] && echo f"
		),
		want("echo")
	);
}

/// `sub//g` and `$PWD//sub///g` name `sub/g`.
#[test]
fn an_empty_component_names_the_directory_reached() {
	let setup = [File("sub/g", "G")];
	assert_eq!(
		bash(
			&setup,
			"echo $(< sub//g) $(< $PWD//sub///g); [[ -e sub//g ]] && echo e1; echo y > sub//h; echo \
			 $(< sub/h)"
		),
		("G G\ne1\ny\n".into(), String::new(), 0)
	);
	// Control: the same without empty components.
	assert_eq!(
		bash(
			&setup,
			"echo $(< sub/g) $(< $PWD/sub/g); [[ -e sub/g ]] && echo e1; echo y > sub/h; echo $(< \
			 sub/h)"
		),
		("G G\ne1\ny\n".into(), String::new(), 0)
	);
}

/// A name ending in `/` names a directory or nothing: `f/` of a file is
/// `ENOTDIR`, a redirection creating `g/` is `EISDIR` (Linux), zsh's `rm f/`
/// is `ENOTDIR` and `ln -s f nl/` `ENOENT`.
#[test]
fn a_trailing_slash_needs_a_directory() {
	let setup = [File("f", "F"), Dir("sub")];
	assert_eq!(
		bash(
			&setup,
			"[[ -e f/ ]] || echo nf; echo $(< f/)\necho x > g/; echo $?; [[ -e g ]] || echo nog"
		),
		(
			"nf\n\n1\nnog\n".into(),
			"bash: line 1: f/: Not a directory\nbash: line 2: g/: Is a directory\n".into(),
			0
		)
	);
	let setup = [File("f", "F"), Dir("dd")];
	assert_eq!(
		zsh(
			&setup,
			"zmodload zsh/files; rm f/; echo $?; ln -s f nl/; echo $?; [[ -e f && ! -e nl ]] && echo \
			 kept"
		),
		(
			"1\n1\nkept\n".into(),
			"zsh:rm:1: f/: not a directory\nzsh:ln:1: `nl/': no such file or directory\n".into(),
			0
		)
	);
	// Control: a directory with a trailing `/`.
	assert_eq!(
		bash(
			&[Dir("sub")],
			"[[ -d sub/ ]] && echo d; [[ -e sub/ ]] && echo e; echo x > sub/g; echo $(< sub/g)"
		),
		("d\ne\nx\n".into(), String::new(), 0)
	);
	assert_eq!(
		zsh(
			&[Dir("dd")],
			"zmodload zsh/files; rmdir dd/; echo $?; mkdir nd/; echo $?; [[ -d nd && ! -e dd ]] && \
			 echo made"
		),
		("0\n0\nmade\n".into(), String::new(), 0)
	);
}

/// `../a` from `sub` is `a`, for reading, a redirection and zsh's `mkdir`
/// and `mv`; `/..` is `/`.
#[test]
fn a_dot_dot_component_names_the_parent() {
	let setup = [Dir("sub"), File("a", "A")];
	assert_eq!(
		bash(
			&setup,
			"cd sub; echo $(< ../a); echo y > ../b; cd ..; echo $(< b)
echo $(< /..$PWD/a) $(< /../..$PWD/a) $(< /./..$PWD/a)",
		),
		("A\ny\nA A A\n".into(), String::new(), 0)
	);
	assert_eq!(
		zsh(&setup, "zmodload zsh/files; cd sub; mkdir ../nd; mv ../a ../nd/b; cd ..; print -l nd/*"),
		("nd/b\n".into(), String::new(), 0)
	);
	// Control: the same by absolute names.
	assert_eq!(
		bash(
			&setup,
			"cd sub; echo $(< $OLDPWD/a); echo y > $OLDPWD/b; cd ..; echo $(< b) $(< $PWD/a)"
		),
		("A\ny A\n".into(), String::new(), 0)
	);
}

/// A symbolic link before the last component is followed: `l/g` is
/// `top/sub/g` when `l` holds `top/sub`, for reading, a redirection, `test`
/// and zsh's `mkdir`, `mv`, `rm` and `rmdir`; and `l/..` is the physical
/// parent `top`, not `.`.
#[test]
fn a_link_before_the_last_component_is_followed() {
	let setup = [File("top/sub/g", "G"), Link("l", "top/sub")];
	assert_eq!(
		bash(&setup, "echo $(< l/g); echo z > l/new; echo $(< top/sub/new); [[ -f l/g ]] && echo f"),
		("G\nz\nf\n".into(), String::new(), 0)
	);
	assert_eq!(
		zsh(
			&setup,
			"zmodload zsh/files; mkdir l/nd; mv l/g l/nd/h; rm l/nd/h; rmdir l/nd; print -r -- \
			 top/sub/*(N) end"
		),
		("end\n".into(), String::new(), 0)
	);
	assert_eq!(
		bash(
			&[Dir("top/sub"), File("top/f", "T"), File("f", "R"), Link("l", "top/sub")],
			"echo $(< l/../f)"
		),
		("T\n".into(), String::new(), 0)
	);
	// Control: the link's target by name, and the link as the last
	// component.
	assert_eq!(
		bash(
			&setup,
			"echo $(< top/sub/g); echo z > top/sub/new; echo $(< top/sub/new); [[ -L l && -d l ]] && \
			 echo l"
		),
		("G\nz\nl\n".into(), String::new(), 0)
	);
}

/// A relative link target is walked from the link's directory, physically:
/// `m` holding `l/../f` is `top/f` when `l` holds `top/sub`, not `f`.
#[test]
fn a_link_target_is_walked_from_the_links_directory() {
	let setup = [
		Dir("top/sub"),
		File("top/f", "T"),
		File("f", "R"),
		Link("l", "top/sub"),
		Link("m", "l/../f"),
	];
	assert_eq!(bash(&setup, "echo $(< m)"), ("T\n".into(), String::new(), 0));
	// Control: targets with `.` and `..` that cross no link.
	assert_eq!(
		bash(
			&[File("top/sub/g", "G"), Link("l3", "./top/./sub/g"), Link("l4", "top/sub/../sub/g")],
			"echo $(< l3) $(< l4)"
		),
		("G G\n".into(), String::new(), 0)
	);
}

/// A link loop fails every lookup that follows it (`ELOOP`), `test -e` too;
/// `test -L` looks at the link itself.
#[test]
fn a_link_loop_fails_every_lookup_through_it() {
	let setup = [Link("lp", "lp")];
	assert_eq!(
		bash(&setup, "[[ -e lp ]] || echo loop; [[ -L lp ]] && echo link"),
		("loop\nlink\n".into(), String::new(), 0)
	);
	// Control: opening it.
	assert_eq!(
		bash(&setup, "echo $(< lp)"),
		("\n".into(), "bash: line 1: lp: Too many levels of symbolic links\n".into(), 0)
	);
}

/// zsh/files gives the file system a last `.` as written: `rmdir dd/.` is
/// `EINVAL`, `mv dd/. ee` `EBUSY` and `rm -r dd/.` ends in `rmdir`'s
/// `EINVAL`; `dd` stays.
#[test]
fn zsh_files_passes_a_last_dot_on() {
	let setup = [Dir("dd")];
	assert_eq!(
		zsh(
			&setup,
			"zmodload zsh/files; rmdir ./dd/.; echo $?; mv dd/. ee; echo $?; rm -r dd/.; echo $?; [[ \
			 -d dd && ! -e ee ]] && echo kept",
		),
		(
			"1\n1\n1\nkept\n".into(),
			"zsh:rmdir:1: cannot remove directory `./dd/.': invalid argument\nzsh:mv:1: `dd/.': \
			 device or resource busy\nzsh:rm:1: dd/.: invalid argument\n"
				.into(),
			0
		)
	);
	// Control: `dd` by its name.
	assert_eq!(
		zsh(
			&setup,
			"zmodload zsh/files; mkdir dd; echo $?; rm dd; echo $?; rmdir ./dd; echo $?; [[ -e dd ]] \
			 || echo gone"
		),
		(
			"1\n1\n0\ngone\n".into(),
			"zsh:mkdir:1: cannot make directory `dd': file exists\nzsh:rm:1: dd: is a directory\n"
				.into(),
			0
		)
	);
}

/// `.`, `..` and `/` name nothing a call can make, remove or rename, with
/// Linux's errors (measured with Python's `os` calls on ext4).
#[test]
fn dot_dot_dot_and_the_root_are_no_name_to_make_or_remove() {
	use io::ErrorKind::{
		AlreadyExists, DirectoryNotEmpty, InvalidInput, IsADirectory, ResourceBusy,
	};
	let mut fs = fs_with(&[Dir("dd"), File("f", "F")]);
	assert_eq!(kind(fs.rmdir(p("/tmp/wd/dd/."))), Err(InvalidInput));
	assert_eq!(kind(fs.rmdir(p("/tmp/wd/dd/.."))), Err(DirectoryNotEmpty));
	assert_eq!(kind(fs.rmdir(p("/"))), Err(ResourceBusy));
	assert_eq!(kind(fs.unlink(p("/tmp/wd/dd/."))), Err(IsADirectory));
	assert_eq!(kind(fs.unlink(p("/tmp/wd/dd/.."))), Err(IsADirectory));
	assert_eq!(kind(fs.rename(p("/tmp/wd/dd/."), p("/tmp/wd/ee"))), Err(ResourceBusy));
	assert_eq!(kind(fs.rename(p("/tmp/wd/f"), p("/tmp/wd/dd/.."))), Err(ResourceBusy));
	assert_eq!(kind(fs.mkdir(p("/tmp/wd/dd/."), 0o755)), Err(AlreadyExists));
	assert_eq!(kind(fs.mkdir(p("/tmp/wd/dd/.."), 0o755)), Err(AlreadyExists));
	assert_eq!(kind(fs.symlink(p("f"), p("/tmp/wd/dd/."))), Err(AlreadyExists));
	assert_eq!(kind(fs.link(p("/tmp/wd/f"), p("/tmp/wd/dd/.."))), Err(AlreadyExists));
	assert_eq!(fs.read("/tmp/wd/dd/../f").as_deref(), Some(&b"F"[..]));
	// Control: the same calls on names.
	assert_eq!(kind(fs.mkdir(p("/tmp/wd/nd"), 0o755)), Ok(()));
	assert_eq!(kind(fs.rename(p("/tmp/wd/f"), p("/tmp/wd/g"))), Ok(()));
	assert_eq!(kind(fs.unlink(p("/tmp/wd/g"))), Ok(()));
	assert_eq!(kind(fs.rmdir(p("/tmp/wd/dd"))), Ok(()));
	assert_eq!(kind(fs.rmdir(p("/tmp/wd/nd"))), Ok(()));
}

/// A last link whose target ends in `/` names a directory, as a path ending
/// in `/` does; an open that creates `name/` is `EISDIR` whatever `name` is
/// (also a link that loops or leads through a missing directory); a
/// directory takes no second name; a rename onto the same name does
/// nothing, also for a directory with entries; `//srv/f` (a UNC root) is
/// not `/srv/f`. Linux's errors (measured with Python's `os` calls on ext4).
#[test]
fn links_renames_and_creates_follow_linux() {
	use io::ErrorKind::{AlreadyExists, IsADirectory, NotADirectory, NotFound, PermissionDenied};
	let setup = [
		Dir("dd/sub"),
		File("f", "F"),
		Link("dl", "nowhere"),
		Link("ls", "nowhere/"),
		Link("lf", "f/"),
		Link("ldd", "dd/"),
		Link("lo", "lo"),
		Link("lx", "nodir/x"),
	];
	let mut fs = fs_with(&setup);
	let create = crate::bash::OpenFlags::WRITE.with(crate::bash::OpenFlags::CREATE);
	let read = crate::bash::OpenFlags::READ;
	let open = |fs: &mut MemFs, path: &str, flags| kind(fs.open(p(path), flags, 0o644));
	assert_eq!(open(&mut fs, "/tmp/wd/ls", create), Err(IsADirectory));
	assert_eq!(open(&mut fs, "/tmp/wd/ls", read), Err(NotFound));
	assert_eq!(open(&mut fs, "/tmp/wd/lf", create), Err(IsADirectory));
	assert_eq!(open(&mut fs, "/tmp/wd/lf", read), Err(NotADirectory));
	assert_eq!(
		open(&mut fs, "/tmp/wd/lf", create.with(crate::bash::OpenFlags::EXCL)),
		Err(AlreadyExists)
	);
	assert_eq!(open(&mut fs, "/tmp/wd/ldd", create), Err(IsADirectory));
	assert_eq!(open(&mut fs, "/tmp/wd/dl/", create), Err(IsADirectory));
	assert_eq!(open(&mut fs, "/tmp/wd/lo/", create), Err(IsADirectory));
	assert_eq!(open(&mut fs, "/tmp/wd/lx/", create), Err(IsADirectory));
	assert_eq!(open(&mut fs, "/tmp/wd/x/dl/", create), Err(NotFound));
	assert_eq!(open(&mut fs, "/tmp/wd/f/x/", create), Err(NotADirectory));
	assert_eq!(kind(fs.stat(p("/tmp/wd/lf"), true)), Err(NotADirectory));
	assert_eq!(kind(fs.rename(p("/tmp/wd/f"), p("/tmp/wd/f"))), Ok(()));
	assert_eq!(kind(fs.rename(p("/tmp/wd/dd"), p("/tmp/wd/dd"))), Ok(()));
	assert_eq!(kind(fs.rename(p("/tmp/wd/none"), p("/tmp/wd/none"))), Err(NotFound));
	assert_eq!(kind(fs.link(p("/tmp/wd/dd"), p("/tmp/wd/x"))), Err(PermissionDenied));
	assert_eq!(kind(fs.link(p("/tmp/wd/dd"), p("/tmp/wd/f"))), Err(AlreadyExists));
	fs.add_file("//srv/f", b"S", 0o644);
	assert_eq!(fs.read("//srv/f").as_deref(), Some(&b"S"[..]));
	assert_eq!(fs.read("/srv/f"), None);
	assert_eq!(fs.read("/tmp/wd/f").as_deref(), Some(&b"F"[..]));
	// Control: a link without `/`, a read through `ldd`, a file's link.
	assert_eq!(open(&mut fs, "/tmp/wd/dl", create), Ok(()));
	assert_eq!(open(&mut fs, "/tmp/wd/ldd", read), Ok(()));
	assert_eq!(kind(fs.link(p("/tmp/wd/f"), p("/tmp/wd/g"))), Ok(()));
	assert_eq!(fs.read("/tmp/wd/g").as_deref(), Some(&b"F"[..]));
}

/// `pwd -P` and `cd -P` give the physical directory: in `l`, a link to
/// `top/sub`, that is `/tmp/wd/top/sub`.
#[test]
fn the_physical_directory_resolves_links() {
	let setup = [Dir("top/sub"), Link("l", "top/sub")];
	let want = ("/tmp/wd/l\n/tmp/wd/top/sub\n/tmp/wd/top/sub\n".to_owned(), String::new(), 0);
	assert_eq!(bash(&setup, "cd l; pwd; pwd -P; cd -P .; pwd"), want);
	assert_eq!(zsh(&setup, "cd l; pwd; pwd -P; cd -P .; pwd"), want);
	// Control: a directory reached without a link.
	assert_eq!(
		bash(&setup, "cd top/sub; pwd; pwd -P"),
		("/tmp/wd/top/sub\n/tmp/wd/top/sub\n".into(), String::new(), 0)
	);
}

/// A glob lists the directory its path names: `./sub/*`, `sub/./*`,
/// `sub//*`, and `l/*` through a link.
#[test]
fn a_listing_is_of_the_directory_the_path_names() {
	let setup =
		[File("sub/g", "G"), File("sub/h", "H"), File("top/sub/k", "K"), Link("l", "top/sub")];
	assert_eq!(bash(&setup, "echo l/*"), ("l/k\n".into(), String::new(), 0));
	assert_eq!(
		bash(&setup, "echo ./sub/*; echo sub/./*; echo sub//*"),
		("./sub/g ./sub/h\nsub/./g sub/./h\nsub//g sub//h\n".into(), String::new(), 0)
	);
	// Control: plain paths.
	assert_eq!(
		bash(&setup, "echo sub/*; echo top/sub/*"),
		("sub/g sub/h\ntop/sub/k\n".into(), String::new(), 0)
	);
}

/// On a Windows engine a `/` path resolves `.` as anywhere, and so does a
/// drive path (`C:/wd/./f`), which is absolute on any host.
#[test]
fn a_windows_engine_resolves_slash_paths_and_drive_paths() {
	let fs = fs_with(&[]);
	fs.add_file("C:/wd/f", b"W", 0o644);
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	assert_eq!(
		run_in(fs.clone(), ModeId::Bash, windows, "echo x > ./a; echo $(< ./a) $(< C:/wd/./f)"),
		("x W\n".into(), String::new(), 0)
	);
	// Control: plain paths.
	assert_eq!(
		run_in(fs, ModeId::Bash, windows, "echo x > a; echo $(< a) $(< C:/wd/f)"),
		("x W\n".into(), String::new(), 0)
	);
}

/// A Windows engine takes a drive name in a redirection as absolute on any
/// host, as on Windows, in bash and in zsh: `>` writes it, `<` and `$(< …)`
/// read it, and under noclobber the file there is refused. Control: the
/// same through a relative name, under the working directory.
#[test]
fn a_windows_engine_redirects_to_a_drive_path_on_any_host() {
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	let modes = [
		(ModeId::Bash, "bash", "cannot overwrite existing file"),
		(ModeId::Zsh, "zsh", "file exists"),
	];
	for (mode, shell, refused) in modes {
		for (name, key) in [("C:/wd/./o", "C:/wd/o"), ("./o", "/tmp/wd/o")] {
			let fs = fs_with(&[]);
			fs.add_dir("C:/wd");
			let src = format!("echo x > {name}; read v < {name}; echo $v $(< {name})");
			assert_eq!(
				run_in(fs.clone(), mode, windows, &src),
				("x x\n".into(), String::new(), 0),
				"{shell} {name}"
			);
			assert_eq!(fs.read(key).as_deref(), Some(&b"x\n"[..]), "{shell} {name}");
			let src = format!("set -C; echo y > {name}; echo $?");
			let (out, err, _) = run_in(fs.clone(), mode, windows, &src);
			assert_eq!(out, "1\n", "{shell} {name}");
			assert!(err.contains(refused), "{shell} {name}: {err}");
			assert_eq!(fs.read(key).as_deref(), Some(&b"x\n"[..]), "{shell} {name}");
		}
	}
}

/// A Windows engine globs a drive pattern as absolute on any host, in a
/// word and in a redirection's target, in bash and in zsh, also when the
/// last name has no pattern characters and is looked up with a `stat`.
/// Control: the same pattern as a relative name, under the working
/// directory.
#[test]
fn a_windows_engine_globs_a_drive_path_on_any_host() {
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	for mode in [ModeId::Bash, ModeId::Zsh] {
		for (dir, key) in [("C:/wd", "C:/wd/a.txt"), (".", "/tmp/wd/a.txt")] {
			let fs = fs_with(&[]);
			fs.add_dir("C:/wd");
			fs.add_file(key, b"", 0o644);
			let src = format!("echo {dir}/*.txt; echo y > {dir}/*.t?t; echo $?");
			assert_eq!(
				run_in(fs.clone(), mode, windows, &src),
				(format!("{dir}/a.txt\n0\n"), String::new(), 0),
				"{mode:?} {dir}"
			);
			assert_eq!(fs.read(key).as_deref(), Some(&b"y\n"[..]), "{mode:?} {dir}");
		}
		let fs = fs_with(&[]);
		fs.add_dir("C:/wd");
		fs.add_file("C:/wd/a.txt", b"", 0o644);
		assert_eq!(
			run_in(fs, mode, windows, "echo C:/w?/a.txt"),
			("C:/wd/a.txt\n".into(), String::new(), 0),
			"{mode:?}"
		);
	}
}

/// A Windows engine takes a drive name as absolute on any host in the
/// builtins that look a name up: `test -e`, `[[ -e ]]`, `.`/`source`,
/// `command -v`, bash's `hash -p` (a directory is refused) and `cd`, in bash
/// and in zsh. Control: the same through a relative name, under the working
/// directory.
#[test]
fn a_windows_engine_looks_up_a_drive_path_in_builtins_on_any_host() {
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	for (dir, root) in [("C:/wd", "C:/wd"), ("d", "/tmp/wd/d")] {
		let fs = || {
			let fs = fs_with(&[]);
			fs.add_dir("C:/wd");
			fs.add_file(&format!("{root}/f"), b"W", 0o644);
			fs.add_file(&format!("{root}/lib.sh"), b"v=sourced\n", 0o644);
			fs.add_file(&format!("{root}/tool"), b"#!/bin/sh\n", 0o755);
			fs
		};
		let looks = format!(
			"test -e {dir}/f && echo t; [[ -e {dir}/f ]] && echo c; . {dir}/lib.sh; echo $v; command \
			 -v {dir}/tool"
		);
		let (out, err, st) = run_in(
			fs(),
			ModeId::Bash,
			windows,
			&format!("{looks}; hash -p {dir} h; echo $?; cd {dir} && echo $(< f)"),
		);
		assert_eq!((out, st), (format!("t\nc\nsourced\n{dir}/tool\n1\nW\n"), 0), "bash {dir}");
		assert!(err.contains(&format!("{dir}: Is a directory")), "bash {dir}: {err}");
		assert_eq!(
			run_in(fs(), ModeId::Zsh, windows, &format!("{looks}; cd {dir} && echo $(< f)")),
			(format!("t\nc\nsourced\n{dir}/tool\nW\n"), String::new(), 0),
			"zsh {dir}"
		);
	}
}

/// bash's `cd` on a Windows engine takes a drive name as absolute, so
/// `CDPATH` is not searched for it, as for `/x`, and a root-relative name
/// (`\top`) is on the working directory's drive and a drive-relative one
/// (`C:logs`) under the working directory there, not searched either.
/// Control: a relative name is found through `CDPATH` (and printed).
#[test]
fn a_windows_engine_cd_searches_no_cdpath_for_a_drive_path() {
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	let fs = fs_with(&[File("e/C:/wd/f", "E"), File("e/d/f", "E")]);
	fs.add_file("C:/wd/f", b"W", 0o644);
	fs.add_file("C:/top/f", b"T", 0o644);
	fs.add_file("C:/search/top/f", b"S", 0o644);
	fs.add_file("C:/wd/logs/f", b"L", 0o644);
	fs.add_file("C:/search/C:logs/f", b"S", 0o644);
	let cd = |dir: &str| format!("CDPATH=/tmp/wd/e; cd {dir} && echo $(< f)");
	assert_eq!(
		run_in(fs.clone(), ModeId::Bash, windows, &cd("C:/wd")),
		("W\n".into(), String::new(), 0)
	);
	for (dir, found) in [(r"'\top'", "T\n"), ("C:logs", "L\n")] {
		assert_eq!(
			run_in(
				fs.clone(),
				ModeId::Bash,
				windows,
				&format!("cd C:/wd && CDPATH=C:/search; cd {dir} && echo $(< f)")
			),
			(found.into(), String::new(), 0),
			"{dir}"
		);
	}
	assert_eq!(
		run_in(fs, ModeId::Bash, windows, &cd("d")),
		("/tmp/wd/e/d\nE\n".into(), String::new(), 0)
	);
}

/// zsh/files builtins on a Windows engine take a drive path as the engine
/// does, on any host: `mkdir C:/wd/new` makes that directory, and
/// `mkdir -p` starts under the drive's root (it makes no `C:` in the
/// working directory) and makes each parent, also of a name spelled with
/// `\`, whose last `\` is no component: the leaf gets the `-m` mode (0500,
/// not writable), each parent more (zsh 5.9: `mkdir -p -m 500 q/r/`). A
/// verbatim drive or UNC path (`\\?\C:\…`, `\\?\UNC\srv\share\…`) makes
/// what its plain spelling names, each parent too. Control: a relative
/// name is made in the working directory.
#[test]
fn a_windows_engine_zsh_files_builtin_makes_a_drive_path() {
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	let fs = fs_with(&[]);
	fs.add_dir("C:/wd");
	fs.add_dir("//srv/share");
	let script = r"zmodload zsh/files; mkdir C:/wd/new d && echo n > C:/wd/new/f && echo d > d/f
mkdir -p C:/wd/a/b && echo p > C:/wd/a/b/f
mkdir -p -m 500 'C:\wd\q\r\' && [[ -d C:/wd/q/r && ! -w C:/wd/q/r ]] && echo leaf
[[ -w C:/wd/q ]] && echo mid
mkdir -p '\\?\UNC\srv\share\new\child' '\\?\C:\wd\v\w' && echo verbatim
[[ -d //srv/share/new/child && -d C:/wd/v/w ]] && echo plain
[[ -e /tmp/wd/C: ]] || echo clean";
	assert_eq!(
		run_in(fs.clone(), ModeId::Zsh, windows, script),
		("leaf\nmid\nverbatim\nplain\nclean\n".into(), String::new(), 0)
	);
	assert_eq!(fs.read("C:/wd/new/f").as_deref(), Some(&b"n\n"[..]));
	assert_eq!(fs.read("/tmp/wd/d/f").as_deref(), Some(&b"d\n"[..]));
	assert_eq!(fs.read("C:/wd/a/b/f").as_deref(), Some(&b"p\n"[..]));
}

/// zsh's `autoload -r` on a Windows engine keeps the drive directory it
/// found the definition in as it is spelled (a link there unresolved), and
/// the call loads it from there even after `fpath` changed. zsh 5.9 does
/// so for a `/` directory: with `link` pointed at `three` after the
/// `autoload -r`, the call runs `three`'s file, not `one`'s (where the link
/// pointed) nor `two`'s (the new `fpath`). Control: the same with `/`
/// directories. A bare drive in `fpath` (`C:`) takes `/` before the name,
/// as release 5 does: from `C:/`, autoload and `zcompile -a` find
/// `C:/example`.
#[test]
fn a_windows_engine_autoload_keeps_a_drive_directory() {
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	for root in ["C:", "/tmp/wd"] {
		let mut fs = fs_with(&[]);
		for name in ["one", "two", "three"] {
			fs.add_file(&format!("{root}/{name}/example"), format!("echo {name}\n").as_bytes(), 0o644);
		}
		now(fs.symlink(BStr::new(&format!("{root}/one")), BStr::new(&format!("{root}/link"))))
			.expect("the setup makes the link");
		let script = format!(
			"zmodload zsh/files; fpath=({root}/link); autoload -r example; rm {root}/link; ln -s \
			 {root}/three {root}/link; fpath=({root}/two); example"
		);
		assert_eq!(
			run_in(fs, ModeId::Zsh, windows, &script),
			("three\n".into(), String::new(), 0),
			"{root}"
		);
	}
	// A bare drive in `$fpath` takes `/` before the name, so from the
	// drive's root `C:` finds `C:/example`, for autoload and `zcompile -a`.
	let at_root = "cd C:/; fpath=(C:); autoload example";
	for (then, out) in [("example", "root\n"), ("zcompile -a out example; echo $?", "0\n")] {
		let fs = fs_with(&[]);
		fs.add_file("C:/example", b"echo root\n", 0o644);
		assert_eq!(
			run_in(fs, ModeId::Zsh, windows, &format!("{at_root}; {then}")),
			(out.into(), String::new(), 0),
			"{then}"
		);
	}
}

/// zsh's `zcompile -a` finds a function in `$fpath` as `autoload` does: an
/// empty entry is the working directory, also after one that has nothing
/// (zsh 5.9's `getfpfunc`: `fpath=(missing '' other)` compiles
/// `./example`). Control: `fpath=(.)`.
#[test]
fn zcompile_a_finds_a_function_in_fpath_as_autoload_does() {
	let compile = |entry: &str, out: &str| {
		format!(
			"fpath=({entry}); autoload example; zcompile -a out example; echo $?; [[ -f {out} ]] && \
			 echo zwc"
		)
	};
	for entry in ["missing '' other", "."] {
		assert_eq!(
			zsh(&[File("example", "echo hi\n")], &compile(entry, "out.zwc")),
			("0\nzwc\n".into(), String::new(), 0),
			"{entry}"
		);
	}
}

/// zsh's `cd` on a Windows engine under a verbatim working directory
/// (`\\?\C:\t.`, whose last component keeps it verbatim; only `\`
/// separates there): a root-relative name is on its drive, a relative
/// name is joined with `\` (`.` dropped), and
/// `cd -s` refuses a symbolic link in any component, split at `\`, and
/// of a relative name at either separator. Control: `cd -s` through real
/// directories, and `cd` without `-s` through the link.
#[test]
fn a_windows_engine_zsh_cd_walks_a_verbatim_path_by_its_components() {
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	let mut fs = fs_with(&[]);
	fs.add_dir("C:/t./real/leaf");
	now(fs.symlink(p("C:/t./real"), p("C:/t./link"))).expect("the setup makes the link");
	let script = r"cd '\\?\C:\t.' && print -r -- $PWD
cd -s '\t.\real\leaf' && print -r -- $PWD
cd '\\?\C:\t.' && { cd -s '\t.\link\leaf' 2>/dev/null || print refused }
cd -s link/leaf 2>/dev/null || print refused
cd -s real/./leaf && print -r -- $PWD
cd '\\?\C:\t.' && cd '\t.\link\leaf' && print -r -- $PWD";
	let want = [r"\\?\C:\t.", r"\\?\C:\t.\real\leaf", "refused", "refused"]
		.into_iter()
		.chain([r"\\?\C:\t.\real\leaf", r"\\?\C:\t.\link\leaf", ""])
		.collect::<Vec<_>>()
		.join("\n");
	assert_eq!(run_in(fs, ModeId::Zsh, windows, script), (want, String::new(), 0));
}

/// zsh's `cd` under a verbatim working directory (`\\?\C:\t.`) takes `..`
/// in a relative name as zsh's `fixdir` does elsewhere: `x/..` goes when
/// `x` is a directory (a link to one too), and when `x` is none the rest
/// is walked as written (and fails, also where `x` is a file or a link to
/// one); under `CHASE_DOTS` or `CHASE_LINKS` (or `cd -P`) `..` is the
/// physical parent, never above the root, and `cd -s` refuses the link
/// before it. zsh 5.9 gives these answers for the same tree under
/// `/tmp/wd/t`. Windows' own rules: a drive-relative name (`C:real`, also
/// a CDPATH entry) is under the working directory on its drive; a
/// root-relative one (`\o.\.\real`) is a name under the drive's root,
/// whose `..` zsh takes as in a relative name (zsh 5.9 answers the same
/// for `/tmp/wd/t/up/../real`); a verbatim path spelled out takes `..` as
/// a name, which no directory has, also as a CDPATH entry. A real path
/// that needs the prefix (`o.`) keeps it. Control: `cd -s` without
/// `CHASE_DOTS`, where `up/..` goes before the walk, and with it through
/// real directories; a verbatim CDPATH entry with no `..`. A file before a
/// physical `..`, or on the way to it, gives the kernel's `ENOTDIR` text,
/// and a missing part `ENOENT`'s, as in zsh 5.9.
#[test]
fn a_windows_engine_zsh_cd_takes_dot_dot_under_a_verbatim_directory_as_zsh_does() {
	let windows = EngineConfig { platform: Platform::Windows, ..EngineConfig::default() };
	let mut fs = fs_with(&[]);
	fs.add_dir("C:/t./real/child");
	fs.add_dir("C:/t./paths/inner");
	fs.add_file("C:/t./file", b"x\n", 0o644);
	fs.add_dir("C:/o./real");
	fs.add_dir("C:/other/sub");
	fs.add_dir("C:/other/real");
	now(fs.symlink(p("C:/other/sub"), p("C:/t./up"))).expect("the setup makes the link");
	now(fs.symlink(p("C:/t./file"), p("C:/t./flink"))).expect("the setup makes the link");
	let script = r"W='\\?\C:\t.'
cd $W; cd up/../real && print -r -- plain=$PWD
cd $W; setopt chasedots; cd -s up/../real 2>/dev/null; print -r -- hard=$?
cd $W; cd up/../real && print -r -- chase=$PWD
cd '\\?\C:\o.'; cd -s real/../real; print -r -- hard-real=$? $PWD
cd $W; cd -P ../../..; print -r -- root=$? $PWD
cd $W; unsetopt chasedots; cd missing/../real 2>/dev/null; print -r -- missing=$? $PWD
cd $W; cd -s up/../real; print -r -- nochase-hard=$? $PWD
cd $W; cd file/../real 2>/dev/null; print -r -- file=$?
cd $W; cd -P file/../real 2>/dev/null; print -r -- file-P=$?
cd $W; cd flink/../real 2>/dev/null; print -r -- flink=$?
cd $W; cd C:real; print -r -- drive=$? $PWD
cd $W; cdpath=(C:paths); cd inner >/dev/null; print -r -- cdpath=$? $PWD; cdpath=()
cd $W; cd '\\?\C:\t.\real\..\real' 2>/dev/null; print -r -- spelled=$? $PWD
cd $W; cd '\o.\.\real'; print -r -- rooted=$? $PWD
cd $W; cd '\t.\up\..\real'; print -r -- rooted-up=$? $PWD
cd $W; cd -P '\t.\up\..\real'; print -r -- rooted-P=$? $PWD
cd $W; setopt chasedots; cd -s '\t.\up\..\real' 2>/dev/null; print -r -- rooted-hard=$?
unsetopt chasedots
cd $W; cdpath=('\\?\C:\t.\real\..\real'); cd child 2>/dev/null; print -r -- cdpath-spelled=$? $PWD
cd $W; cdpath=('\\?\C:\t.\real'); cd child >/dev/null; print -r -- cdpath-verbatim=$? $PWD
cdpath=()
cd $W; cd -P '\t.\file\..\real' 2>&1; print -r -- rooted-file-P=$?
cd $W; cd -P file/../real 2>&1; print -r -- file-P-text=$?
cd $W; cd -P '\t.\file\child\..\real' 2>&1; print -r -- rooted-file-child=$?
cd $W; cd -P '\t.\missing\child\..\real' 2>&1; print -r -- rooted-missing-child=$?
cd $W; setopt chaselinks; cd up/../real; print -r -- links=$? $PWD";
	let want = r"plain=\\?\C:\t.\real
hard=1
chase=C:/other/real
hard-real=0 \\?\C:\o.\real
root=0 C:/
missing=1 \\?\C:\t.
nochase-hard=0 \\?\C:\t.\real
file=1
file-P=1
flink=1
drive=0 \\?\C:\t.\real
cdpath=0 \\?\C:\t.\paths\inner
spelled=1 \\?\C:\t.
rooted=0 \\?\C:\o.\real
rooted-up=0 \\?\C:\t.\real
rooted-P=0 C:/other/real
rooted-hard=1
cdpath-spelled=1 \\?\C:\t.
cdpath-verbatim=0 \\?\C:\t.\real\child
zsh:cd:23: not a directory: \t.\file\..\real
rooted-file-P=1
zsh:cd:24: not a directory: file/../real
file-P-text=1
zsh:cd:25: not a directory: \t.\file\child\..\real
rooted-file-child=1
zsh:cd:26: no such file or directory: \t.\missing\child\..\real
rooted-missing-child=1
links=0 C:/other/real
";
	assert_eq!(run_in(fs, ModeId::Zsh, windows, script), (want.into(), String::new(), 0));
}

/// A Windows drive path and a UNC path walk their components under their
/// root, as a `/` path does: `.` and `..` resolve, `..` stays at the root,
/// and `\` separates components too (Windows' rules), also in a link
/// target met under such a root, whose own drive root is its root. A
/// verbatim path names what its plain spelling names, but no `.` or `..`
/// resolves in it. Under `/` a link target `C:/f` is a relative name, as
/// on Linux, and so is a verbatim one (`\\?\C:\f`, a name with `\` in it),
/// also for a link under `/` reached from a drive.
#[test]
fn windows_roots_resolve_dot_components() {
	let mut fs = MemFs::new();
	fs.add_file("C:/wd/f", b"W", 0o644);
	fs.add_file("D:/x/h", b"D", 0o644);
	fs.add_file("//srv/share/g", b"U", 0o644);
	fs.add_file("//srv/share/wd/f", b"V", 0o644);
	fs.add_file("C:/f", b"X", 0o644);
	fs.add_file("/tmp/wd/C:/f", b"L", 0o644);
	fs.add_file(r"/tmp/wd/\\?\C:\f", b"Q", 0o644);
	fs.add_file(r"/tmp/wd/C:\f", b"S", 0o644);
	for (target, link) in [
		(".\\f", "C:/wd/l"),
		("D:/x/h", "C:/wd/d"),
		("C:/f", "/tmp/wd/l"),
		(r"\\?\C:\f", "/tmp/wd/q"),
		("/tmp/wd/q", "C:/wd/bridge"),
	] {
		now(fs.symlink(BStr::new(target), BStr::new(link))).expect("the setup makes the link");
	}
	now(fs.symlink(BStr::new(r"\\?\C:\f"), BStr::new("C:/wd/v"))).expect("the setup makes the link");
	for path in ["C:/wd/./f", "C:/wd/../wd/f", "C:/../wd/f", "C:\\wd\\.\\f", "C:/wd//f", "C:/wd/l"] {
		assert_eq!(fs.read(path).as_deref(), Some(&b"W"[..]), "{path}");
	}
	for path in ["//srv/share/./g", "//srv/share/../g", "\\\\srv\\share\\g"] {
		assert_eq!(fs.read(path).as_deref(), Some(&b"U"[..]), "{path}");
	}
	// A verbatim drive or UNC path names what its plain spelling names.
	assert_eq!(fs.read(r"\\?\C:\wd\f").as_deref(), Some(&b"W"[..]));
	assert_eq!(fs.read(r"\\?\UNC\srv\share\g").as_deref(), Some(&b"U"[..]));
	assert_eq!(fs.read(r"\\?\UNC/srv\share\g").as_deref(), Some(&b"U"[..]));
	assert_eq!(fs.read("C:/wd/v").as_deref(), Some(&b"X"[..]));
	assert_eq!(fs.read("//srv/share/wd\\f").as_deref(), Some(&b"V"[..]));
	assert_eq!(fs.read("C:/wd/d").as_deref(), Some(&b"D"[..]));
	assert_eq!(fs.read("/tmp/wd/l").as_deref(), Some(&b"L"[..]));
	assert_eq!(fs.read("/tmp/wd/q").as_deref(), Some(&b"Q"[..]));
	assert_eq!(fs.read("C:/wd/bridge").as_deref(), Some(&b"Q"[..]));
	// Windows takes `.` and `..` in a verbatim path as names, which no file
	// system has (their plain spellings above resolve them).
	for path in [r"\\?\C:\wd\..\wd\f", r"\\?\C:\wd\.\f", r"\\?\UNC\srv\share\..\share\g"] {
		assert_eq!(fs.read(path), None, "{path}");
	}
	// Control: the keys as made, and names that are not there.
	assert_eq!(fs.read("C:/wd/f").as_deref(), Some(&b"W"[..]));
	assert_eq!(fs.read("//srv/share/g").as_deref(), Some(&b"U"[..]));
	assert_eq!(fs.read("C:/f").as_deref(), Some(&b"X"[..]));
	assert_eq!(fs.read("C:/wd/g"), None);
	assert_eq!(fs.read(r"\\?\C:\wd\g"), None);
}

/// `EBADF` (or `Unsupported` where there is no errno) and `EPIPE` by name,
/// any other error by its text.
fn error_name(e: &io::Error) -> String {
	#[cfg(unix)]
	let bad_fd = e.raw_os_error() == Some(libc::EBADF);
	#[cfg(not(unix))]
	let bad_fd = e.kind() == io::ErrorKind::Unsupported;
	if bad_fd {
		"EBADF".into()
	} else if e.kind() == io::ErrorKind::BrokenPipe {
		"EPIPE".into()
	} else {
		e.to_string()
	}
}

/// What a read of `file` gives at once: its text, its error, or `None`
/// when it waits.
fn read_now(file: &mut dyn crate::bash::File) -> Option<Result<String, String>> {
	let mut buf = [0u8; 8];
	let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
	match file.poll_read(&mut cx, &mut buf) {
		std::task::Poll::Ready(Ok(n)) => Some(Ok(String::from_utf8_lossy(&buf[..n]).into_owned())),
		std::task::Poll::Ready(Err(e)) => Some(Err(error_name(&e))),
		std::task::Poll::Pending => None,
	}
}

/// Write `text` to `file` at once: `Ok` or its error.
fn write_now(file: &mut dyn crate::bash::File, text: &str) -> Result<(), String> {
	let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
	match file.poll_write(&mut cx, text.as_bytes()) {
		std::task::Poll::Ready(Ok(_)) => Ok(()),
		std::task::Poll::Ready(Err(e)) => Err(error_name(&e)),
		std::task::Poll::Pending => Err("waits".into()),
	}
}

/// A FIFO passes what is written once, in order. A read end takes part in
/// one session of writers: the one open when it opens, else one that ended
/// before any reader opened (on Linux that writer's open would have waited
/// for this reader), else the next. It reads end of file once its session
/// has ended and the bytes are read; before, a read waits. Once no end of
/// a session a reader took part in is open, its unread bytes are gone, and
/// a write with no reader left is `EPIPE`. A read of a write-only end, and
/// a write to a read-only one, is `EBADF`. (Linux's answers, as uid 1000.)
/// Control: a regular file gives its bytes to each reader.
#[test]
fn a_fifo_passes_bytes_once_in_sessions() {
	use crate::bash::OpenFlags;
	let text = |s: &str| Some(Ok(s.to_owned()));
	let mut fs = fs_with(&[Fifo("ff"), File("f", "F")]);
	let mut open = |name: &str, flags| {
		now(fs.open(BStr::new(&format!("/tmp/wd/{name}")), flags, 0)).expect("opens")
	};
	let mut w = open("ff", OpenFlags::WRITE);
	assert_eq!(write_now(&mut *w, "a"), Ok(()));
	drop(w);
	let mut r = open("ff", OpenFlags::READ);
	assert_eq!(read_now(&mut *r), text("a"));
	assert_eq!(read_now(&mut *r), text(""));
	drop(r);
	// A new reader waits for the next writer.
	let mut r = open("ff", OpenFlags::READ);
	assert_eq!(read_now(&mut *r), None);
	let mut w = open("ff", OpenFlags::WRITE);
	assert_eq!(write_now(&mut *w, "b"), Ok(()));
	assert_eq!(read_now(&mut *r), text("b"));
	assert_eq!(read_now(&mut *r), None);
	assert_eq!(read_now(&mut *w), Some(Err("EBADF".into())));
	assert_eq!(write_now(&mut *r, "c"), Err("EBADF".into()));
	drop(w);
	assert_eq!(read_now(&mut *r), text(""));
	drop(r);
	// Bytes no one read are gone once both ends close.
	let r = open("ff", OpenFlags::READ);
	let mut w = open("ff", OpenFlags::WRITE);
	assert_eq!(write_now(&mut *w, "old"), Ok(()));
	drop((w, r));
	let mut r = open("ff", OpenFlags::READ);
	assert_eq!(read_now(&mut *r), None);
	let mut w = open("ff", OpenFlags::WRITE);
	assert_eq!(write_now(&mut *w, "new"), Ok(()));
	assert_eq!(read_now(&mut *r), text("new"));
	drop(r);
	assert_eq!(write_now(&mut *w, "more"), Err("EPIPE".into()));
	drop(w);
	// A reader that opens while an ended session's bytes wait for an older
	// reader reads none of them; it starts with the next writer.
	let mut r1 = open("ff", OpenFlags::READ);
	let mut w = open("ff", OpenFlags::WRITE);
	assert_eq!(write_now(&mut *w, "old"), Ok(()));
	drop(w);
	let mut r2 = open("ff", OpenFlags::READ);
	assert_eq!(read_now(&mut *r2), None);
	assert_eq!(read_now(&mut *r1), text("old"));
	let mut w = open("ff", OpenFlags::WRITE);
	assert_eq!(write_now(&mut *w, "new"), Ok(()));
	assert_eq!(read_now(&mut *r2), text("new"));
	drop((w, r1, r2));
	// Control: a regular file.
	for _ in 0..2 {
		assert_eq!(read_now(&mut *open("f", OpenFlags::READ)), text("F"));
	}
}

/// An open of a FIFO for a direction its owner's mode bits do not allow is
/// `EACCES`, as for its owner who is not root, whatever the bits of the
/// other classes (Linux as uid 1000: mode `0240` refuses `O_RDONLY` and
/// `O_RDWR`). Control: the direction the owner may use opens.
#[test]
fn a_fifo_open_needs_its_owners_mode_bits() {
	use io::ErrorKind::PermissionDenied;

	use crate::bash::OpenFlags;
	let mut fs = fs_with(&[ReadOnlyFifo("ro")]);
	fs.add_file("/tmp/wd/wo", b"", 0o010_240);
	let mut open = |name: &str, flags| kind(fs.open(p(&format!("/tmp/wd/{name}")), flags, 0));
	let both = OpenFlags::READ.with(OpenFlags::WRITE);
	assert_eq!(open("wo", OpenFlags::READ), Err(PermissionDenied));
	assert_eq!(open("wo", both), Err(PermissionDenied));
	assert_eq!(open("ro", OpenFlags::WRITE), Err(PermissionDenied));
	assert_eq!(open("ro", both), Err(PermissionDenied));
	// Control.
	assert_eq!(open("wo", OpenFlags::WRITE), Ok(()));
	assert_eq!(open("ro", OpenFlags::READ), Ok(()));
}

/// zsh's `zselect` finds a FIFO end ready only the way it is open: a
/// write-only end is never readable and a read-only one never writable, as
/// in zsh 5.9 (`zsh -f -c`, as uid 1000). Control: the ends open that way,
/// and a regular file open for writing, which is always readable.
#[test]
fn zsh_zselect_sees_which_way_a_fifo_end_is_open() {
	let script = "zmodload zsh/zselect; exec 3<>ff 4>ff; zselect -t 0 -r 4; echo r4 $?; zselect -t \
	              0 -w 4; echo w4 $? $reply; zselect -t 0 -r 3; echo r3 $?; echo hi >&4; zselect \
	              -t 0 -r 3; echo r3 $? $reply; exec 5<ff; zselect -t 0 -w 5; echo w5 $?; exec \
	              6>>f; zselect -t 0 -r 6; echo r6 $? $reply";
	assert_eq!(
		zsh(&[Fifo("ff"), File("f", "F")], script),
		("r4 1\nw4 0 -w 4\nr3 1\nr3 0 -r 3\nw5 1\nr6 0 -r 6\n".into(), String::new(), 0)
	);
}

/// On the operating system's file system an open that creates `f/` fails
/// with the kernel's `EISDIR` when `f` is a file too (bash 5.3.0 prints
/// `f/: Is a directory` for `echo x > f/`), not with the `ENOTDIR` that a
/// `stat` of `f/` gives.
#[cfg(unix)]
#[test]
fn an_os_open_creating_a_name_with_a_trailing_slash_is_eisdir() {
	use crate::bash::OpenFlags;
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("f"), b"F").unwrap();
	let name = |rel: &str| BString::from(format!("{}/{rel}", dir.path().display()));
	let create = OpenFlags::WRITE
		.with(OpenFlags::CREATE)
		.with(OpenFlags::TRUNC);
	let mut fs = crate::sys::StdFs::default();
	assert_eq!(
		kind(fs.open(BStr::new(&name("f/")), create, 0o644)),
		Err(io::ErrorKind::IsADirectory)
	);
	// Control: a new `g/`, reading `f/`, and `f`.
	assert_eq!(
		kind(fs.open(BStr::new(&name("g/")), create, 0o644)),
		Err(io::ErrorKind::IsADirectory)
	);
	assert_eq!(
		kind(fs.open(BStr::new(&name("f/")), OpenFlags::READ, 0)),
		Err(io::ErrorKind::NotADirectory)
	);
	assert_eq!(kind(fs.open(BStr::new(&name("f")), create, 0o644)), Ok(()));
}
