//! The shell's locale as a command it starts would see it: its search
//! path, its working directory, and the locale utility that answers for
//! it. A test that changes or reads what belongs to the whole process runs
//! in a process of its own, whatever runs it
//! ([`crate::own_process::own_process`]).

#[cfg(target_os = "linux")]
use std::{
	fs,
	path::{Path, PathBuf},
	process::Command,
};

use super::codeset_is_utf8;

/// A locale name is UTF-8 by its codeset (`C.UTF-8`, `en_US.utf8@euro`),
/// or by being that codeset alone (`LC_CTYPE=UTF-8`).
/// Failure mode: a codeset-only name read as no UTF-8, so `grep` would
/// read bytes in a UTF-8 locale.
#[test]
fn a_codeset_only_name_of_utf8_is_utf8() {
	for name in ["C.UTF-8", "en_US.utf8@euro", "UTF-8", "utf8"] {
		assert!(codeset_is_utf8(name), "{name}");
	}
	for name in ["en_US", "en_US.ISO-8859-1", "de_DE@euro"] {
		assert!(!codeset_is_utf8(name), "{name}");
	}
}

/// `grep` stays in the C locale when any category the shell names cannot
/// load, as GNU's `setlocale(LC_ALL, "")` does; `LC_ALL` overrides every
/// category, and an empty variable is unset. Failure mode: `é` counted as
/// a letter where GNU grep counts it as two bytes.
#[cfg(unix)]
#[test]
fn an_unloadable_category_leaves_the_c_locale() {
	use super::{locale_is_utf8, locale_loadable};
	use crate::host::Host;

	const MISSING: &str = "xx_YY.UTF-8";
	let utf8 = super::utf8_locale();
	let ask = |env: &[(&str, &str)]| {
		let (mut host, _) = Host::for_test("probe", "", "/");
		for (key, value) in env {
			host.set_test_var(key, value);
		}
		locale_is_utf8(&host)
	};
	if !ask(&[("LC_ALL", utf8)]) || locale_loadable(MISSING, libc::LC_COLLATE_MASK) {
		eprintln!("skipping: needs {utf8} and a C library that refuses {MISSING}");
		return;
	}
	for (env, expected) in [
		(&[("LC_CTYPE", utf8)][..], true),
		(&[("LC_CTYPE", utf8), ("LC_COLLATE", MISSING)], false),
		(&[("LC_CTYPE", utf8), ("LANG", MISSING)], false),
		(&[("LC_ALL", utf8), ("LC_COLLATE", MISSING)], true),
		(&[("LC_CTYPE", utf8), ("LC_COLLATE", "")], true),
	] {
		assert_eq!(ask(env), expected, "{env:?}");
	}
}

/// Sets (`Some`) or removes (`None`) a variable of this process's
/// environment, for a test that has a process of its own (`own_process`).
#[cfg(unix)]
fn set_own_env(key: &str, value: Option<&std::ffi::OsStr>) {
	assert!(
		std::env::var_os("PI_BUILTINS_TEST_OWN_PROCESS").is_some(),
		"only a test in a process of its own changes the process's environment"
	);
	// SAFETY: the caller's test has a process of its own (`own_process`,
	// checked above), and nothing else in it reads the environment while
	// the test runs.
	unsafe {
		match value {
			Some(value) => std::env::set_var(key, value),
			None => std::env::remove_var(key),
		}
	}
}

/// A locale that loads from the system's locales is loaded once and kept:
/// 100 probes of one name and mask make one `newlocale` call, 100 reads of
/// its codeset make one, and 100 of grep's start-up questions after the
/// first make none. For an empty name, `newlocale` reads `LC_ALL`, the
/// category's variable and `LANG`, so a changed value makes a call of its
/// own, and going back to the earlier value finds the earlier object. With
/// a locale directory in `LOCPATH`, or a relative entry in a variable libc
/// reads, nothing is kept and each probe loads. Failure mode: each probe
/// freed its object, glibc dropped the locale's data with it, and every
/// probe read the locale's files again on the thread that runs the shell's
/// commands.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn a_locale_that_loads_is_loaded_once_for_its_environment() {
	use super::{
		Codeset, is_utf8_charset, keep_system_locales, loaded_codeset_here, locale_is_utf8, locale_loadable,
		newlocale_calls,
	};

	if !crate::own_process::own_process() {
		return;
	}
	// Only the system's locales are kept (`LoadKey::here`).
	keep_system_locales();
	let utf8 = super::utf8_locale();
	// The `newlocale` calls that 100 runs of `probe` make, each of which
	// has to answer `true`.
	let calls = |probe: &dyn Fn() -> bool| {
		let before = newlocale_calls();
		for run in 0..100 {
			assert!(probe(), "run {run}");
		}
		newlocale_calls() - before
	};
	let ctype_numeric = libc::LC_CTYPE_MASK | libc::LC_NUMERIC_MASK;
	assert_eq!(calls(&|| locale_loadable(utf8, ctype_numeric)), 1, "{utf8} for LC_CTYPE and LC_NUMERIC");
	let codeset = || matches!(loaded_codeset_here(utf8), Codeset::Loaded(codeset) if is_utf8_charset(&codeset));
	assert_eq!(calls(&codeset), 1, "the codeset of {utf8}");
	let (mut host, _) = crate::host::Host::for_test("grep", "", "/");
	host.set_test_var("LC_ALL", utf8);
	assert!(locale_is_utf8(&host), "grep's first question under LC_ALL={utf8}");
	assert_eq!(calls(&|| locale_is_utf8(&host)), 0, "grep's questions once its locale is kept");

	let empty_name = || locale_loadable("", libc::LC_CTYPE_MASK);
	set_own_env("LC_ALL", Some(utf8.as_ref()));
	assert_eq!(calls(&empty_name), 1, "the empty name under LC_ALL={utf8}");
	set_own_env("LC_ALL", Some("C".as_ref()));
	assert_eq!(calls(&empty_name), 1, "the empty name under LC_ALL=C");
	set_own_env("LC_ALL", Some(utf8.as_ref()));
	assert_eq!(calls(&empty_name), 0, "the empty name under LC_ALL={utf8} again");
	set_own_env("LC_ALL", None);

	let elsewhere = tempfile::tempdir().unwrap();
	let c = || locale_loadable("C", libc::LC_CTYPE_MASK);
	assert_eq!(calls(&c), 1, "C");
	set_own_env("LOCPATH", Some(elsewhere.path().as_os_str()));
	assert_eq!(calls(&c), 100, "C with a locale directory in LOCPATH");
	set_own_env("LOCPATH", None);
	set_own_env("GCONV_PATH", Some("relative/gconv".as_ref()));
	assert_eq!(calls(&c), 100, "C with a relative GCONV_PATH");
	set_own_env("GCONV_PATH", None);
	assert_eq!(calls(&c), 0, "C as first asked, again");
}

/// A name that does not load is asked of libc once while the files a load
/// of it reads are unchanged, for whether it loads and for its codeset
/// alike, and asked again once one of them changes: here the archive
/// `LOCALE_ARCHIVE` names, which appears. Failure mode: a `newlocale` on
/// every call for a missing locale, so a user whose `LC_*` names one has
/// each command load it on the thread that runs the shell's commands; or a
/// kept miss that no longer follows what libc finds once the files change.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn a_locale_that_does_not_load_is_asked_again_once_its_files_change() {
	use super::{Codeset, keep_system_locales, loaded_codeset_here, locale_loadable, newlocale_calls};

	const MISSING: &str = "xx_YY.UTF-8";
	if !crate::own_process::own_process() {
		return;
	}
	keep_system_locales();
	// Asked of libc directly, so that a wrong answer here fails below
	// rather than skipping.
	// SAFETY: a valid NUL-terminated name and a null base; a locale object
	// returned is freed at once.
	let loads = unsafe {
		let made = libc::newlocale(libc::LC_COLLATE_MASK, c"xx_YY.UTF-8".as_ptr(), std::ptr::null_mut());
		if !made.is_null() {
			libc::freelocale(made);
		}
		!made.is_null()
	};
	if loads {
		eprintln!("skipping: needs a C library that refuses {MISSING}");
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let archive = dir.path().join("locale-archive");
	set_own_env("LOCALE_ARCHIVE", Some(archive.as_os_str()));
	// The `newlocale` calls that 3 runs of `probe` make, each of which has
	// to answer `true`.
	let calls = |probe: &dyn Fn() -> bool| {
		let before = newlocale_calls();
		for run in 0..3 {
			assert!(probe(), "run {run}");
		}
		newlocale_calls() - before
	};
	let refused = || !locale_loadable(MISSING, libc::LC_COLLATE_MASK);
	let unloadable = || matches!(loaded_codeset_here(MISSING), Codeset::Unloadable);
	assert_eq!(calls(&refused), 1, "whether {MISSING} loads");
	assert_eq!(calls(&unloadable), 1, "the codeset of {MISSING}");
	fs::write(&archive, b"").unwrap();
	assert_eq!(calls(&refused), 1, "whether {MISSING} loads, once the archive appeared");
	assert_eq!(calls(&unloadable), 1, "the codeset of {MISSING}, once the archive appeared");
	assert_eq!(calls(&refused), 0, "whether {MISSING} loads, the archive unchanged since");
}

/// A locale in a directory this process names in `LOCPATH` is read from its
/// files on every call, as it was before anything was kept: once its
/// `LC_CTYPE` is removed it no longer loads, and under a relative `LOCPATH`
/// the working directory decides whether it loads. Failure mode: an object
/// kept from the first load, which glibc answers from whatever the files
/// now hold, in whichever directory the process is.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn a_locale_under_locpath_is_read_from_its_files_each_time() {
	use super::{Codeset, loaded_codeset_here, locale_loadable};

	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let inside = dir.path().join("inside");
	let outside = dir.path().join("outside");
	fs::create_dir_all(&inside).unwrap();
	fs::create_dir_all(outside.join("locales")).unwrap();
	let copied = Command::new("cp").arg("-a").arg(&locales).arg(inside.join("locales")).output().unwrap();
	assert!(copied.status.success(), "cp -a {} {}: {copied:?}", locales.display(), inside.display());
	let latin = |answer: Codeset| matches!(answer, Codeset::Loaded(codeset) if codeset == "ISO-8859-1");
	let ctype_numeric = libc::LC_CTYPE_MASK | libc::LC_NUMERIC_MASK;

	set_own_env("LOCPATH", Some("locales".as_ref()));
	std::env::set_current_dir(&inside).unwrap();
	let loaded_inside = locale_loadable(SHELL_ONLY_LOCALE, libc::LC_ALL_MASK);
	let latin_inside = latin(loaded_codeset_here(SHELL_ONLY_LOCALE));
	std::env::set_current_dir(&outside).unwrap();
	let loaded_outside = locale_loadable(SHELL_ONLY_LOCALE, ctype_numeric);
	let codeset_outside = loaded_codeset_here(SHELL_ONLY_LOCALE);

	set_own_env("LOCPATH", Some(locales.as_os_str()));
	let loaded = locale_loadable(SHELL_ONLY_LOCALE, libc::LC_ALL_MASK);
	let latin_before = latin(loaded_codeset_here(SHELL_ONLY_LOCALE));
	fs::remove_file(locales.join(SHELL_ONLY_LOCALE).join("LC_CTYPE")).unwrap();
	let loaded_after = locale_loadable(SHELL_ONLY_LOCALE, ctype_numeric);
	let codeset_after = loaded_codeset_here(SHELL_ONLY_LOCALE);
	set_own_env("LOCPATH", None);
	std::env::set_current_dir(dir.path()).unwrap();

	assert!(loaded_inside && latin_inside, "a relative LOCPATH from the directory that has the locale");
	assert!(!loaded_outside, "a relative LOCPATH from a directory that has none: loadable");
	assert!(matches!(codeset_outside, Codeset::Unloadable), "and its codeset: {codeset_outside:?}");
	assert!(loaded && latin_before, "the locale before its LC_CTYPE was removed");
	assert!(!loaded_after, "the locale after its LC_CTYPE was removed: loadable");
	assert!(matches!(codeset_after, Codeset::Unloadable), "and its codeset: {codeset_after:?}");
}

/// The variable that names, in the process [`in_locale_root`] started, the
/// directory bound over the system's locale directory.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const LOCALE_ROOT: &str = "PI_BUILTINS_TEST_LOCALE_ROOT";

/// Whether the calling test is to run its body here: `true` in the process
/// this started for it, in a user and mount namespace of its own where the
/// directory `make_root` made is bound over `/usr/lib/locale`, so that glibc
/// reads the locales the test put there as the system's own. Otherwise this
/// starts that process, this test binary again for the test alone, fails
/// unless the test passed there, and returns `false`. It skips the test
/// (`skipped: <reason>`) when `make_root` gives no directory, or the system
/// lets no process bind one (`unshare -Urm`, `mount --bind`).
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn in_locale_root(make_root: impl FnOnce(&Path) -> Option<PathBuf>) -> bool {
	const BIND: &str = r#"mount --bind "$1" /usr/lib/locale && shift && exec "$@""#;

	let test = std::thread::current().name().expect("a test's own thread").to_owned();
	if std::env::var_os(LOCALE_ROOT).is_some() {
		assert_eq!(std::env::var("PI_BUILTINS_TEST_OWN_PROCESS").as_deref(), Ok(test.as_str()));
		return true;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(root) = make_root(dir.path()) else { return false };
	let bound = Command::new("unshare").args(["-Urm", "sh", "-c", BIND, "sh"]).arg(&root).arg("true").output();
	match bound {
		Ok(bound) if bound.status.success() => {},
		Ok(bound) => {
			eprintln!("skipped: no mount namespace to bind a locale root in: {}", String::from_utf8_lossy(&bound.stderr).trim());
			return false;
		},
		Err(err) => {
			eprintln!("skipped: unshare could not run: {err}");
			return false;
		},
	}
	let ran = Command::new("unshare")
		.args(["-Urm", "sh", "-c", BIND, "sh"])
		.arg(&root)
		.arg(std::env::current_exe().unwrap())
		.args(["--exact", &test, "--test-threads=1", "--nocapture"])
		.env("PI_BUILTINS_TEST_OWN_PROCESS", &test)
		.env(LOCALE_ROOT, &root)
		.output()
		.unwrap();
	let out = String::from_utf8_lossy(&ran.stdout);
	let err = String::from_utf8_lossy(&ran.stderr);
	assert!(ran.status.success() && out.contains("1 passed"), "{test} failed under a locale root:\n{out}{err}");
	false
}

/// A system locale directory for [`in_locale_root`] that holds copies of
/// the system's `C.utf8` under names of their own, in directories and in
/// an archive of its own, two of them with their `LC_CTYPE` moved to
/// `LC_CTYPE/SYS_LC_CTYPE`: `None`, with a skip line, when the system has no
/// `C.utf8` to copy or `localedef` cannot build the archive.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn system_locale_root(dir: &Path) -> Option<PathBuf> {
	let source = Path::new("/usr/lib/locale/C.utf8");
	if !source.join("LC_CTYPE").exists() {
		eprintln!("skipped: no {} to copy", source.display());
		return None;
	}
	let root = dir.join("root");
	let archived = dir.join("archived");
	fs::create_dir_all(&root).unwrap();
	fs::create_dir_all(&archived).unwrap();
	fs::write(root.join(".omp-test-root"), b"").unwrap();
	let copy = |to: PathBuf| {
		let copied = Command::new("cp").arg("-a").arg(source).arg(&to).output().unwrap();
		assert!(copied.status.success(), "cp -a {} {}: {copied:?}", source.display(), to.display());
	};
	for name in [
		"omp_dir_old",
		"omp_dir_new",
		"omp_dir_fresh",
		"omp_file_old",
		"omp_file_new",
		"omp_mask_old",
		"omp_mask_new",
		"omp_sys_old",
		"omp_sys_new",
		"omp_held_old",
		"omp_held_new",
		"omp_race_new",
	] {
		copy(root.join(name));
	}
	// glibc reads `LC_CTYPE/SYS_LC_CTYPE` where `LC_CTYPE` is a directory.
	for name in ["omp_sys_old", "omp_sys_new"] {
		let ctype = root.join(name).join("LC_CTYPE");
		let moved = root.join(name).join("LC_CTYPE.moved");
		fs::rename(&ctype, &moved).unwrap();
		fs::create_dir(&ctype).unwrap();
		fs::rename(&moved, ctype.join("SYS_LC_CTYPE")).unwrap();
	}
	for name in ["omp_arc_old", "omp_arc_new", "omp_arc_fresh"] {
		copy(archived.join(name));
	}
	let prefix = dir.join("prefix");
	fs::create_dir_all(prefix.join("usr/lib/locale")).unwrap();
	let built = Command::new("localedef")
		.arg(format!("--prefix={}", prefix.display()))
		.arg("--add-to-archive")
		.args(["omp_arc_old", "omp_arc_new", "omp_arc_fresh"].map(|name| archived.join(name)))
		.output();
	if !localedef_built(built, "an archive of copies of C.utf8") {
		return None;
	}
	fs::rename(prefix.join("usr/lib/locale/locale-archive"), root.join("locale-archive")).unwrap();
	Some(root)
}

/// A locale from the system's own directory or archive answers, kept, as a
/// fresh load answers, before and after its files change. Side by side in
/// one process, a name asked as every probe asked before objects were kept
/// (`newlocale`, then `freelocale`) and a copy of it asked through
/// [`locale_loadable`] and [`loaded_codeset_here`]; a third copy, removed
/// before it was ever asked for, is the control that the removal took. From
/// a directory, both load until their directory, or only its `LC_CTYPE`,
/// is removed, or its `LC_CTYPE/SYS_LC_CTYPE` emptied in place, then
/// neither does; nor does every category of a name asked first after its
/// `LC_CTYPE` was removed, when only its `LC_CTYPE` was asked for before.
/// From the archive, both still load once they are deleted from it: glibc
/// keeps what it loaded from the archive for the life of the process.
/// Failure mode: a kept object that answers from a directory whose files
/// are gone or changed, which a fresh load would not, or that holds data a
/// fresh load of another key then answers from.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn a_kept_system_locale_answers_as_a_fresh_load_does() {
	use super::{Codeset, keep_system_locales, loaded_codeset_here, locale_loadable, newlocale_calls};

	if !in_locale_root(system_locale_root) {
		return;
	}
	keep_system_locales();
	let system = Path::new("/usr/lib/locale");
	assert!(system.join(".omp-test-root").exists(), "not the test's own locale root");
	// As every probe asked before objects were kept.
	let fresh_for = |name: &str, mask: libc::c_int| {
		let name = std::ffi::CString::new(name).unwrap();
		// SAFETY: a valid NUL-terminated name and a null base; a locale object
		// returned is freed at once.
		unsafe {
			let made = libc::newlocale(mask, name.as_ptr(), std::ptr::null_mut());
			if !made.is_null() {
				libc::freelocale(made);
			}
			!made.is_null()
		}
	};
	let fresh = |name: &str| fresh_for(name, libc::LC_ALL_MASK);
	let kept = |name: &str| {
		let loads = locale_loadable(name, libc::LC_ALL_MASK);
		let codeset = matches!(loaded_codeset_here(name), Codeset::Loaded(codeset) if codeset == "UTF-8");
		assert_eq!(loads, codeset, "{name}: whether it loads, and whether its codeset reads");
		loads
	};
	let asked = |old: &str, new: &str| (fresh(old), kept(new));
	let remove = |path: &Path| match path.is_dir() {
		true => fs::remove_dir_all(path).unwrap(),
		false => fs::remove_file(path).unwrap(),
	};

	let directories = asked("omp_dir_old", "omp_dir_new");
	let files = asked("omp_file_old", "omp_file_new");
	let ctype_only = (
		fresh_for("omp_mask_old", libc::LC_CTYPE_MASK),
		locale_loadable("omp_mask_new", libc::LC_CTYPE_MASK),
	);
	let nested = asked("omp_sys_old", "omp_sys_new");
	let before = newlocale_calls();
	let again = asked("omp_dir_old", "omp_dir_new").1;
	let reloads = newlocale_calls() - before;
	// In place, so that no directory's stamp changes: first, before any
	// removal changes one, the stamp of `/usr/lib/locale` among them.
	for name in ["omp_sys_old", "omp_sys_new"] {
		let inner = system.join(name).join("LC_CTYPE/SYS_LC_CTYPE");
		fs::OpenOptions::new().write(true).open(&inner).unwrap().set_len(0).unwrap();
	}
	let nested_gone = asked("omp_sys_old", "omp_sys_new");
	for name in ["omp_mask_old", "omp_mask_new"] {
		remove(&system.join(name).join("LC_CTYPE"));
	}
	// First after that removal, before any other call lets go of what
	// changed.
	let ctype_only_gone = (fresh("omp_mask_old"), locale_loadable("omp_mask_new", libc::LC_ALL_MASK));
	for name in ["omp_dir_old", "omp_dir_new", "omp_dir_fresh"] {
		remove(&system.join(name));
	}
	for name in ["omp_file_old", "omp_file_new"] {
		remove(&system.join(name).join("LC_CTYPE"));
	}
	let directories_gone = asked("omp_dir_old", "omp_dir_new");
	let directory_control = fresh("omp_dir_fresh");
	let files_gone = asked("omp_file_old", "omp_file_new");

	let archived = asked("omp_arc_old", "omp_arc_new");
	let deleted = Command::new("localedef")
		.arg("--delete-from-archive")
		.args(["omp_arc_old", "omp_arc_new", "omp_arc_fresh"].into_iter().flat_map(|name| [name.to_owned(), format!("{name}.utf8")]))
		.output()
		.unwrap();
	assert!(deleted.status.success(), "localedef --delete-from-archive: {deleted:?}");
	let archived_gone = asked("omp_arc_old", "omp_arc_new");
	let archive_control = fresh("omp_arc_fresh");

	assert_eq!(directories, (true, true), "from directories");
	assert_eq!(files, (true, true), "from directories, with every file");
	assert!(again && reloads == 0, "asked again, unchanged: loads {again}, with {reloads} newlocale calls");
	assert!(!directory_control, "the control: a directory removed before it was asked for loads");
	assert_eq!(directories_gone, (false, false), "once the directories were removed");
	assert_eq!(files_gone, (false, false), "once LC_CTYPE was removed from the directories");
	assert_eq!(ctype_only, (true, true), "for LC_CTYPE alone");
	assert_eq!(ctype_only_gone, (false, false), "for every category, first asked once LC_CTYPE was removed");
	assert_eq!(nested, (true, true), "with LC_CTYPE/SYS_LC_CTYPE");
	assert_eq!(nested_gone, (false, false), "once LC_CTYPE/SYS_LC_CTYPE was emptied in place");
	assert_eq!(archived, (true, true), "from the archive");
	assert!(!archive_control, "the control: a locale deleted from the archive before it was asked for loads");
	assert_eq!(archived_gone, (true, true), "once deleted from the archive");
}

/// A load made while a caller still holds an object of ours outside the
/// map is not kept: glibc answers it from the data that object holds, which
/// a fresh load reads again once the caller lets it go. Side by side, a name
/// held as a caller held an object before objects were kept (`newlocale`,
/// freed later) and a copy held as a caller holds one from
/// [`super::locale_object`], each for `LC_CTYPE`. Once their `LC_CTYPE` is
/// removed, both load for every category while held, and neither does once
/// let go. The held copy was kept, then let go from the map by the load of
/// every category, because its files changed. Failure mode: a load answered
/// from held data and kept, which still answers after the holder let go.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn a_load_while_a_let_go_object_is_held_is_not_kept() {
	use super::{keep_system_locales, locale_loadable, locale_object};

	if !in_locale_root(system_locale_root) {
		return;
	}
	keep_system_locales();
	let system = Path::new("/usr/lib/locale");
	assert!(system.join(".omp-test-root").exists(), "not the test's own locale root");
	// As every probe asked before objects were kept.
	let fresh = |name: &std::ffi::CStr| {
		// SAFETY: a valid NUL-terminated name and a null base; a locale object
		// returned is freed at once.
		unsafe {
			let made = libc::newlocale(libc::LC_ALL_MASK, name.as_ptr(), std::ptr::null_mut());
			if !made.is_null() {
				libc::freelocale(made);
			}
			!made.is_null()
		}
	};
	// SAFETY: a valid NUL-terminated name and a null base; freed below.
	let old = unsafe { libc::newlocale(libc::LC_CTYPE_MASK, c"omp_held_old".as_ptr(), std::ptr::null_mut()) };
	assert!(!old.is_null(), "omp_held_old for LC_CTYPE");
	let new = locale_object(c"omp_held_new", libc::LC_CTYPE_MASK).expect("omp_held_new for LC_CTYPE");
	assert!(new.is_kept(), "omp_held_new for LC_CTYPE is kept");
	for name in ["omp_held_old", "omp_held_new"] {
		fs::remove_file(system.join(name).join("LC_CTYPE")).unwrap();
	}
	let held = (fresh(c"omp_held_old"), locale_loadable("omp_held_new", libc::LC_ALL_MASK));
	// SAFETY: made by `newlocale` above, and freed once.
	unsafe { libc::freelocale(old) };
	drop(new);
	let let_go = (fresh(c"omp_held_old"), locale_loadable("omp_held_new", libc::LC_ALL_MASK));

	assert_eq!(held, (true, true), "for every category, while each LC_CTYPE object is held");
	assert_eq!(let_go, (false, false), "for every category, once each was let go");
}

/// A load whose sweep looked before another thread kept an object is not
/// kept: that object was not checked against its files by the sweep, and
/// glibc answers the load from its data. One thread loads a copy for
/// `LC_CTYPE` and pauses before it keeps it; the copy's `LC_CTYPE` is then
/// removed; a second thread lets go of what changed, pauses while the first
/// keeps its object, then loads every category, which glibc answers from
/// the kept `LC_CTYPE` data (the control that the order took). The next call
/// lets go of that object, whose file is gone, and then every category no
/// longer loads, as a load and a free no longer does. Failure mode: the
/// second load kept under the files as they were after the removal, still
/// answering from the data the first object held.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn a_load_whose_sweep_another_keeping_passed_is_not_kept() {
	use std::{sync::mpsc, time::Duration};

	use super::{Pause, keep_system_locales, locale_loadable, pause_at};

	if !in_locale_root(system_locale_root) {
		return;
	}
	keep_system_locales();
	let system = Path::new("/usr/lib/locale");
	assert!(system.join(".omp-test-root").exists(), "not the test's own locale root");
	let limit = Duration::from_secs(30);
	let (loaded, first_loaded) = mpsc::channel();
	let (go_first, first_go) = mpsc::channel();
	let first = std::thread::spawn(move || {
		pause_at(Pause::BeforeKeeping, move || {
			loaded.send(()).unwrap();
			first_go.recv().unwrap();
		});
		locale_loadable("omp_race_new", libc::LC_CTYPE_MASK)
	});
	first_loaded.recv_timeout(limit).expect("the first thread loaded and paused before keeping");
	fs::remove_file(system.join("omp_race_new/LC_CTYPE")).unwrap();
	let (swept, second_swept) = mpsc::channel();
	let (go_second, second_go) = mpsc::channel();
	let second = std::thread::spawn(move || {
		pause_at(Pause::AfterSweep, move || {
			swept.send(()).unwrap();
			second_go.recv().unwrap();
		});
		locale_loadable("omp_race_new", libc::LC_ALL_MASK)
	});
	second_swept.recv_timeout(limit).expect("the second thread swept and paused");
	go_first.send(()).unwrap();
	let first = first.join().unwrap();
	go_second.send(()).unwrap();
	let second = second.join().unwrap();
	let after = locale_loadable("omp_race_new", libc::LC_ALL_MASK);
	// SAFETY: a valid NUL-terminated name and a null base; a locale object
	// returned is freed at once.
	let fresh = unsafe {
		let made = libc::newlocale(libc::LC_ALL_MASK, c"omp_race_new".as_ptr(), std::ptr::null_mut());
		if !made.is_null() {
			libc::freelocale(made);
		}
		!made.is_null()
	};

	assert!(first, "LC_CTYPE, loaded before its removal");
	assert!(second, "every category, answered from the kept LC_CTYPE data");
	assert_eq!((after, fresh), (false, false), "every category, once the kept LC_CTYPE object was let go");
}

/// A kept answer does not wait for a load on another thread. One thread is
/// asleep in a load that holds glibc's locale lock; a second is asleep in
/// [`super::locale_object`]'s own `newlocale` for a name not kept, which waits for
/// that lock (the control that it is held). A probe of a kept name then
/// answers at once and calls no `newlocale`. Failure mode: a kept answer
/// that asks libc again, or takes a lock that a load holds (the map's, or
/// libc's), and waits as long as that load does.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn a_kept_answer_does_not_wait_for_a_load_on_another_thread() {
	use std::{
		sync::mpsc,
		thread::JoinHandle,
		time::{Duration, Instant},
	};

	use super::{keep_system_locales, locale_loadable, newlocale_calls};

	/// Waits until thread `tid` of this process is asleep (`S`), as a
	/// thread that waits for a lock or in `open` is, while `thread` has not
	/// returned.
	fn asleep(tid: libc::pid_t, thread: &JoinHandle<()>, what: &str) {
		let stat = format!("/proc/self/task/{tid}/stat");
		let deadline = Instant::now() + Duration::from_secs(30);
		loop {
			assert!(!thread.is_finished(), "{what} returned: it never waited");
			let state = fs::read_to_string(&stat).unwrap();
			if state.rsplit_once(") ").is_some_and(|(_, rest)| rest.starts_with('S')) {
				return;
			}
			assert!(Instant::now() < deadline, "{what} was not asleep in 30 s: {state}");
			std::thread::sleep(Duration::from_millis(1));
		}
	}

	if !crate::own_process::own_process() {
		return;
	}
	keep_system_locales();
	let utf8 = super::utf8_locale();
	assert!(locale_loadable(utf8, libc::LC_CTYPE_MASK), "{utf8} for LC_CTYPE");
	// A locale whose `LC_CTYPE` is a FIFO nobody writes to: the thread that
	// loads it blocks in `open` with glibc's locale lock held.
	let dir = tempfile::tempdir().unwrap();
	fs::create_dir_all(dir.path().join("omp_probe_fifo")).unwrap();
	let fifo = dir.path().join("omp_probe_fifo/LC_CTYPE");
	nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::from_bits_truncate(0o600)).unwrap();
	set_own_env("LOCPATH", Some(dir.path().as_os_str()));
	let (started, holding) = mpsc::channel();
	let holder = std::thread::spawn(move || {
		// SAFETY: gettid takes no arguments.
		started.send(unsafe { libc::gettid() }).unwrap();
		// SAFETY: a valid NUL-terminated name; the call blocks, and a handle,
		// if it ever returns one, is leaked with the thread.
		unsafe { libc::newlocale(libc::LC_CTYPE_MASK, c"omp_probe_fifo".as_ptr(), std::ptr::null_mut()) };
	});
	// As in `a_locale_lock_another_thread_holds_does_not_reach_the_lookup`:
	// the holder asleep after it sent its id holds the lock.
	asleep(holding.recv().unwrap(), &holder, "the holding thread's newlocale");
	// The holder read `LOCPATH` when it started; the probes below read none.
	set_own_env("LOCPATH", None);
	// A probe on a thread of its own: its id, then its answer and the
	// `newlocale` calls it made.
	let probe = |mask: libc::c_int| {
		let (started, id) = mpsc::channel();
		let (answered, answer) = mpsc::channel();
		let thread = std::thread::spawn(move || {
			// SAFETY: gettid takes no arguments.
			started.send(unsafe { libc::gettid() }).unwrap();
			let before = newlocale_calls();
			let loads = locale_loadable(utf8, mask);
			let _ = answered.send((loads, newlocale_calls() - before));
		});
		(id.recv().unwrap(), answer, thread)
	};
	// The name not kept is asked first, and sleeps in its `newlocale`, which
	// waits for libc's lock, before the kept name is asked.
	let (fresh_id, fresh, fresh_thread) = probe(libc::LC_TIME_MASK);
	asleep(fresh_id, &fresh_thread, &format!("the probe of {utf8} for LC_TIME"));
	let (_, kept, _) = probe(libc::LC_CTYPE_MASK);
	let kept = kept.recv_timeout(Duration::from_secs(10));
	let waited = fresh.recv_timeout(Duration::from_secs(2));
	// Let the holding thread out of `open`, and with it the lock.
	let _ = fs::OpenOptions::new().write(true).open(&fifo);
	let after = match waited {
		Ok(answer) => Ok(answer),
		Err(_) => fresh.recv_timeout(Duration::from_secs(30)),
	};
	assert_eq!(kept, Ok((true, 0)), "the kept {utf8} for LC_CTYPE, while a load of it for LC_TIME waited");
	assert!(waited.is_err(), "the control: {utf8} for LC_TIME answered while the lock was held: {waited:?}");
	assert_eq!(after, Ok((true, 1)), "{utf8} for LC_TIME once the lock was let go");
}

/// A locale name no installed locale archive can answer for, so only the
/// directory the test generates can supply it.
#[cfg(target_os = "linux")]
const SHELL_ONLY_LOCALE: &str = "omp_rsync_latin1";

/// An ISO-8859-1 locale under `<dir>/locales/<SHELL_ONLY_LOCALE>`, built with
/// `localedef`. ISO-8859-1 represents every byte, so rsync 3.5.1 under it
/// prints a non-ASCII name's bytes (measured: `env -i LOCPATH=… LC_ALL=…
/// rsync -ai "src/ünï.txt" dst/` prints them) where the C locale escapes
/// them. `None` when `localedef` cannot build the locale, after a
/// `skipped: <reason>` diagnostic. Tests that need generated locale data
/// return; the signal-mask test continues with the `locales` directory
/// and checks masks and ignored dispositions without that data.
#[cfg(target_os = "linux")]
fn shell_only_locale(dir: &Path) -> Option<PathBuf> {
	let locales = dir.join("locales");
	fs::create_dir_all(locales.join(SHELL_ONLY_LOCALE)).unwrap();
	let built = Command::new("localedef")
		.args(["-i", "en_US", "-f", "ISO-8859-1"])
		.arg(locales.join(SHELL_ONLY_LOCALE))
		.output();
	fs::create_dir_all(dir.join("src")).unwrap();
	fs::write(dir.join("src/ünï.txt"), b"x\n").unwrap();
	localedef_built(built, "en_US ISO-8859-1").then_some(locales)
}

/// Whether a `localedef` run built its locale; when not, a skip line for
/// the calling test.
#[cfg(target_os = "linux")]
fn localedef_built(built: std::io::Result<std::process::Output>, what: &str) -> bool {
	match built {
		Ok(out) if out.status.success() => true,
		Ok(out) => {
			eprintln!("skipped: localedef could not build {what}: {}", String::from_utf8_lossy(&out.stderr).trim());
			false
		},
		Err(err) => {
			eprintln!("skipped: localedef could not run for {what}: {err}");
			false
		},
	}
}

/// Makes every path below `parent` one no process can enter, root
/// included: `parent` is moved aside and a regular file put in its place,
/// so a `chdir` below it fails with `ENOTDIR` for every user. A mode bit
/// would not do it: root enters a directory with mode 000 or 600
/// (`CAP_DAC_READ_SEARCH`), and a test that shut a directory that way
/// passed as an ordinary user and failed as root. A process already inside
/// the directory stays inside it, at its new name.
#[cfg(target_os = "linux")]
fn bury(parent: &Path) {
	let mut aside = parent.as_os_str().to_owned();
	aside.push(".aside");
	fs::rename(parent, &aside).unwrap();
	fs::write(parent, b"not a directory\n").unwrap();
}

/// A working directory the child cannot be put into ends the query.
///
/// The error says nothing about what the reference resolves from a
/// directory it is already inside: `EACCES` can come from an ancestor the
/// reference never traverses, and `ENOENT` or `ENOTDIR` can mean the
/// directory was renamed rather than removed. Measured on the gate VM, the
/// reference answers `ISO-8859-1` in the ancestor and renamed cases and
/// `ANSI_X3.4-1968` in the archive one, and this cannot reproduce any of
/// them — so each is reported rather than answered from a question that was
/// changed to make it answerable.
///
/// The `unsearchable` row is the one that changed on purpose: an earlier
/// revision answered `ISO-8859-1` there, which is what the reference
/// answers, by dropping the relative entry. That agreement was luck — the
/// reference is inside a directory no process can enter — and the same
/// reasoning answered wrongly in every other row here.
///
/// Every row's directory is one no process can enter, root included
/// ([`bury`]); none of them asserts which error the child met.
#[cfg(target_os = "linux")]
#[test]
fn a_working_directory_the_child_cannot_enter_is_reported() {
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let mixed = format!("missing:{}", locales.display());
	let listed = format!("locales:{}", locales.display());
	// Each case is a working directory and the search path the shell set in
	// it. The last is the one that used to come back from glibc's locale
	// archive, which an emptied `LOCPATH` turns back on: `en_US.utf8` is
	// installed, and the reference in that directory still reports the C
	// locale because its own `LOCPATH` names nothing it can read.
	let cases: [(&str, &str, &str); 5] = [
		("unsearchable/here", SHELL_ONLY_LOCALE, &mixed),
		("removed", SHELL_ONLY_LOCALE, &mixed),
		("ancestor/child", SHELL_ONLY_LOCALE, "locales"),
		("renamed", SHELL_ONLY_LOCALE, &listed),
		("archive/here", "en_US.utf8", "missing"),
	];
	for (at, locale, path) in cases {
		let cwd = dir.path().join(at);
		fs::create_dir_all(&cwd).unwrap();
		std::os::unix::fs::symlink(&locales, cwd.join("locales")).unwrap();
		// The shell is already in the directory; what no process can do is
		// enter it again, which is what putting a child there asks.
		let (host, _) = crate::host::Host::for_test("rsync", "", &cwd);
		let child = host.child_env();
		match at {
			"removed" => fs::remove_dir_all(&cwd).unwrap(),
			"renamed" => {
				fs::rename(&cwd, dir.path().join("renamed-away")).unwrap();
				fs::write(&cwd, b"not a directory\n").unwrap();
			},
			_ => bury(cwd.parent().unwrap()),
		}
		let env = |key: &str| (key == "LOCPATH").then(|| path.to_owned());
		let answer = crate::locale::loaded_codeset(locale, &env, Some(&child));
		assert!(matches!(&answer, crate::locale::Codeset::Unasked(_)), "{at}: {answer:?}");
	}
}

/// A working directory the child cannot be put into does not stop an answer
/// that never needed one.
///
/// `PATH_LOCALE` is the BSDs' variable, and no libc that runs on Linux
/// reads it, so a relative value there asks for no directory at all: the
/// lookup goes ahead and agrees with the reference.
///
/// A search path whose absolute entries come before its relative ones does
/// *not* get the same treatment, and the second half of this test holds
/// that line. Cutting the list at its first relative entry looked
/// order-preserving and is not: glibc tries each *name* candidate across
/// every directory before the next candidate (`intl/l10nflist.c`), so a
/// prefix can answer from fallback data where the whole list would have
/// found an exact match further along — measured for `astra@special`,
/// where the reference inside the directory chose UTF-8 and the prefix
/// chose Latin-1. A trailing cut can also invent a source: `/nonexistent::missing`
/// cut to `/nonexistent:` ends in an empty entry, which is the root.
#[cfg(target_os = "linux")]
#[test]
fn an_answer_that_needs_no_working_directory_is_still_given() {
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let absolute = locales.display().to_string();
	let cwd = dir.path().join("unsearchable").join("here");
	fs::create_dir_all(&cwd).unwrap();
	let (host, _) = crate::host::Host::for_test("rsync", "", &cwd);
	let child = host.child_env();
	// No process can enter it, root included ([`bury`]).
	bury(cwd.parent().unwrap());
	let free = |key: &str| match key {
		"LOCPATH" => Some(absolute.clone()),
		"PATH_LOCALE" => Some("relative-locales".to_owned()),
		_ => None,
	};
	let answered = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &free, Some(&child));
	// A list that starts absolute still needs the directory, because a
	// later entry can hold the better name candidate.
	let mixed = format!("{absolute}:missing");
	let bound = |key: &str| (key == "LOCPATH").then(|| mixed.clone());
	let reported = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &bound, Some(&child));
	assert!(
		matches!(&answered, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1"),
		"{answered:?}"
	);
	assert!(matches!(&reported, crate::locale::Codeset::Unasked(_)), "{reported:?}");
}

/// A process that has the kernel reap its children cannot hold the
/// utility's number, so no query is started there.
///
/// With `SIGCHLD` ignored or `SA_NOCLDWAIT` set the leader is reaped the
/// moment it exits: `waitid` then says `ECHILD`, the number is back in
/// circulation, and `kill(-pid, SIGKILL)` reaches whatever took it — an
/// unrelated process, three times out of three in a private PID namespace,
/// under each disposition. The lookup reports instead, and nothing it did
/// can have signalled anyone.
#[cfg(target_os = "linux")]
#[test]
fn a_process_whose_children_are_reaped_for_it_asks_nothing() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let shell_path = locales.to_str().unwrap().to_owned();
	let env = move |key: &str| (key == "LOCPATH").then(|| shell_path.clone());
	// The same query answers under the ordinary disposition, so what the
	// second half measures is the disposition and nothing else.
	let ordinary = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, None);
	// SAFETY: this test has a process of its own (`own_process`), which starts no other
	// child; the disposition is put back below.
	let kept = unsafe { libc::signal(libc::SIGCHLD, libc::SIG_IGN) };
	let reaped_for_us = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, None);
	// SAFETY: as above.
	unsafe { libc::signal(libc::SIGCHLD, kept) };
	assert!(
		matches!(&ordinary, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1"),
		"{ordinary:?}"
	);
	let crate::locale::Codeset::Unasked(why) = &reaped_for_us else {
		panic!("{reaped_for_us:?}");
	};
	assert!(why.contains("reap its children"), "{why}");
}

/// A loadability answer needs a whole reply, not only silence.
///
/// A utility that exits 0 writing nothing, and one that floods its output
/// with no diagnostic at all, both pass the quiet test and have reported
/// nothing — and both used to affirm that a locale with no data anywhere
/// loads.
#[cfg(target_os = "linux")]
#[test]
fn a_silent_or_flooding_utility_affirms_nothing() {
	let dir = tempfile::tempdir().unwrap();
	let cases: [(&str, &str, bool); 3] = [
		("quiet", "printf 'ISO-8859-1\\n'\n", true),
		("silent", "exit 0\n", false),
		("flood", "dd if=/dev/zero bs=1024 count=200 2>/dev/null | tr '\\\\0' 'X'\n", false),
	];
	for (name, body, accepts) in cases {
		let program = dir.path().join(name);
		crate::testprog::write(&program, &format!("#!/bin/sh\n{body}"));
		let answer = crate::locale::utility_accepts_for_test(&program, "de_DE@absent;bogus");
		match (&answer, accepts) {
			(crate::locale::Loadable::Yes, true) | (crate::locale::Loadable::Unasked(_), false) => {},
			_ => panic!("{name}: {}", matches!(answer, crate::locale::Loadable::No)),
		}
	}
}

/// A query started while another thread holds the library's abort lock
/// still answers. glibc 2.41's `sigaction` of `SIGABRT` takes that lock
/// for writing, and its `posix_spawn` holds it for reading until the
/// spawn's child runs the program (`_Fork` holds it across the fork
/// itself); musl takes its one `__abort_lock` in the same three places. A
/// child made by `clone3` keeps a copy of that lock as it was: the query's
/// child, putting `SIGABRT` back to default, waited on it until the
/// query's deadline ended it ("was ended before it finished"), which failed
/// a run of `locale::tests` about one time in three on Debian 13. Here the
/// spawn's child is held in an open of a FIFO that has no writer, so the
/// spawn is in flight for the whole query. glibc before 2.41 takes no such
/// lock, and there this passes either way; on musl it fails without the
/// change, as on glibc 2.41.
#[cfg(target_os = "linux")]
#[test]
fn a_spawn_in_flight_on_another_thread_does_not_hold_up_the_query() {
	use std::os::unix::ffi::OsStrExt as _;

	/// Holds the spawner thread and lets the spawn's child out of its open
	/// on every way out of the test, a failure included, so that no child is
	/// left waiting there once this process has ended. The child can be in
	/// one of three places then:
	///
	/// * asleep in its open of the FIFO: an open for reading and writing
	///   never waits on Linux (`fifo(7)`) and counts as a writer, which lets
	///   it out;
	/// * short of its lookup of the FIFO's name: removing the name fails its
	///   open, which ends the spawn;
	/// * between its lookup and its open: it opens the FIFO it found, name
	///   or no name, and waits there for a writer. When the last open file of
	///   a FIFO closes, the kernel lets its pipe go, and the next open makes
	///   a new one that has no writer (`fs/pipe.c`), so a writer closed
	///   before that open lets nobody out.
	///
	/// So the writer stays open until the spawner has returned, which it
	/// does only once its child is past the open or has failed it.
	struct Release<'a> {
		fifo:    &'a Path,
		spawner: Option<std::thread::JoinHandle<libc::c_int>>,
	}
	impl Release<'_> {
		/// Whether the spawner has ended.
		fn spawner_ended(&self) -> bool {
			self.spawner.as_ref().is_some_and(std::thread::JoinHandle::is_finished)
		}

		/// Lets the child out as above and returns how the spawner ended;
		/// `None` once the spawner has been joined. A writer that will not
		/// open lets nobody out, so the spawner is then left unjoined.
		fn let_go(&mut self) -> Option<std::io::Result<std::thread::Result<libc::c_int>>> {
			let spawner = self.spawner.take()?;
			let writer = match fs::OpenOptions::new().read(true).write(true).open(self.fifo) {
				Ok(writer) => writer,
				Err(error) => return Some(Err(error)),
			};
			let removed = fs::remove_file(self.fifo);
			let ended = spawner.join();
			drop(writer);
			Some(removed.map(|()| ended))
		}

		/// The spawner ends before the writer comes only when the spawn
		/// failed: on success it waits for a child that cannot leave the open
		/// until then.
		fn spawn_failed(&mut self) -> ! {
			match self.spawner.take().map(std::thread::JoinHandle::join) {
				Some(Ok(status)) => panic!("the spawn ended, status {status}, before its child was held in the open"),
				Some(Err(panic)) => panic!("the spawn failed before its child was held in the open: {}", panic_text(&*panic)),
				None => unreachable!("the spawner is joined once"),
			}
		}
	}
	impl Drop for Release<'_> {
		fn drop(&mut self) {
			let _ = self.let_go();
		}
	}

	/// What the spawner panicked with.
	fn panic_text(panic: &(dyn std::any::Any + Send)) -> &str {
		let text = panic.downcast_ref::<String>().map(String::as_str);
		text.or_else(|| panic.downcast_ref::<&str>().copied()).unwrap_or("no message")
	}

	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let program = dir.path().join("locale");
	crate::testprog::write(&program, "#!/bin/sh\nprintf 'ISO-8859-1\\n'\n");
	let fifo = dir.path().join("fifo");
	let fifo_c = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
	// SAFETY: a valid NUL-terminated path.
	let made = unsafe { libc::mkfifo(fifo_c.as_ptr(), 0o600) };
	assert_eq!(made, 0, "{}", std::io::Error::last_os_error());
	let (started, spawning) = std::sync::mpsc::channel();
	let spawner = std::thread::spawn(move || {
		// SAFETY: gettid takes no arguments.
		started.send(unsafe { libc::gettid() }).unwrap();
		// SAFETY: the file actions are initialised before use and destroyed
		// after it; every pointer names a live NUL-terminated string, and
		// `argv` and `envp` end in a null pointer.
		unsafe {
			let mut actions = std::mem::MaybeUninit::<libc::posix_spawn_file_actions_t>::uninit();
			assert_eq!(libc::posix_spawn_file_actions_init(actions.as_mut_ptr()), 0);
			// The spawn's child opens the FIFO for reading before it runs
			// `true`, and no writer comes until the query has answered.
			let open = libc::posix_spawn_file_actions_addopen(
				actions.as_mut_ptr(),
				3,
				fifo_c.as_ptr(),
				libc::O_RDONLY,
				0,
			);
			assert_eq!(open, 0);
			let argv = [c"true".as_ptr().cast_mut(), std::ptr::null_mut()];
			let envp = [std::ptr::null_mut::<libc::c_char>()];
			let mut pid: libc::pid_t = 0;
			let spawned = libc::posix_spawn(
				&raw mut pid,
				c"/bin/true".as_ptr(),
				actions.as_ptr(),
				std::ptr::null(),
				argv.as_ptr(),
				envp.as_ptr(),
			);
			libc::posix_spawn_file_actions_destroy(actions.as_mut_ptr());
			assert_eq!(spawned, 0, "posix_spawn: {}", std::io::Error::from_raw_os_error(spawned));
			let mut status = 0;
			assert_eq!(libc::waitpid(pid, &raw mut status, 0), pid);
			status
		}
	});
	let mut release = Release { fifo: &fifo, spawner: Some(spawner) };
	let Ok(spawning) = spawning.recv() else { release.spawn_failed() };
	let children = format!("/proc/self/task/{spawning}/children");
	// The spawn is in flight once its child sleeps in that open. Each pass
	// ends the wait on a fact: the child asleep there; the spawner ended,
	// which only a failed spawn does (its panic is reported); or a read
	// this cannot do (its error is reported). Until one of those, the
	// spawner has not cloned yet or its child is on its way to the open.
	// No deadline decides, so a slow machine only waits longer.
	let child = loop {
		if release.spawner_ended() {
			release.spawn_failed();
		}
		let listed = match fs::read_to_string(&children) {
			Ok(listed) => listed,
			// The thread's directory goes only once the thread has ended.
			Err(_) if release.spawner_ended() => release.spawn_failed(),
			Err(error) => panic!("{children}: {error}; the spawn's child cannot be found without it"),
		};
		if let Some(child) = listed.split_whitespace().next() {
			match fs::read_to_string(format!("/proc/{child}/stat")) {
				Ok(stat) if stat.rsplit_once(") ").is_some_and(|(_, rest)| rest.starts_with('S')) => {
					break child.to_owned();
				},
				Ok(_) => {},
				// Collected since it was listed: the spawn failed, and the next
				// pass finds the spawner ended.
				Err(error)
					if error.kind() == std::io::ErrorKind::NotFound
						|| error.raw_os_error() == Some(libc::ESRCH) => {},
				Err(error) => panic!("/proc/{child}/stat, of the child {children} lists as {listed:?}: {error}"),
			}
		}
		std::thread::yield_now();
	};
	let answer = crate::locale::codeset_from_utility_for_test(&program, "C.UTF-8", &|_: &str| None);
	// A writer lets the spawn's child open the FIFO, run `true` and end.
	let ended = release.let_go().expect("the spawner, joined here first");
	let status = match ended.expect("the FIFO opened as a writer, and then removed") {
		Ok(status) => status,
		Err(panic) => panic!("the spawn after its child {child} left the open: {}", panic_text(&*panic)),
	};
	assert_eq!(status, 0, "the spawn's child {child} ran `true`");
	assert!(
		matches!(&answer, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1"),
		"{answer:?}"
	);
}

/// A query libc could not be asked is not an observation of the C locale.
///
/// Under `SIGCHLD=SIG_IGN` no query runs at all, and reading that refusal
/// as "not a UTF-8 locale" put a newline inside `é`: GNU `fold -w1` on
/// `LC_ALL=C.UTF-8` gives `c3 a9`, and so must this.
#[cfg(target_os = "linux")]
#[test]
fn a_refused_query_falls_back_to_the_name_and_says_so() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let (host, capture) = crate::host::Host::for_test("fold", "", dir.path());
	let mut host = host;
	host.set_test_var("LC_ALL", "C.UTF-8");
	host.set_test_var("LOCPATH", locales.to_str().unwrap());
	// SAFETY: this test has a process of its own (`own_process`), which starts no other
	// child; the disposition is put back below.
	let kept = unsafe { libc::signal(libc::SIGCHLD, libc::SIG_IGN) };
	let utf8 = crate::locale::ctype_is_utf8(&host);
	// SAFETY: as above.
	unsafe { libc::signal(libc::SIGCHLD, kept) };
	assert!(utf8, "a refusal is not an observation of the C locale");
	assert!(
		String::from_utf8_lossy(&capture.stderr()).contains("cannot read the locale"),
		"{}",
		String::from_utf8_lossy(&capture.stderr())
	);
}

/// GNU utilities initialise with `setlocale(LC_ALL, "")`, which fails as a
/// whole when one category's data is missing — and then they run in C.
///
/// Measured against GNU fold 9.12 and sort 9.4: with `LC_ALL` naming a
/// locale that holds only `LC_CTYPE`, `fold -w1` splits `é`; with one that
/// holds only `LC_NUMERIC`, `sort -sn` uses the C decimal point.
#[cfg(target_os = "linux")]
#[test]
fn a_locale_missing_a_category_leaves_the_utilities_in_c() {
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let partial = |name: &str, keep: &str| {
		let built = Command::new("localedef")
			.args(["-i", "de_DE", "-f", "UTF-8"])
			.arg(locales.join(name))
			.output()
			.is_ok_and(|built| built.status.success());
		if !built {
			return false;
		}
		for left in fs::read_dir(locales.join(name)).unwrap() {
			let left = left.unwrap();
			if left.file_name() == keep {
				continue;
			}
			if left.file_type().unwrap().is_dir() {
				fs::remove_dir_all(left.path()).unwrap();
			} else {
				fs::remove_file(left.path()).unwrap();
			}
		}
		true
	};
	if !partial("de_DE@partial;ctype", "LC_CTYPE") || !partial("de_DE@partial;numeric", "LC_NUMERIC") {
		return;
	}
	let shell = |name: &str| {
		let (host, _) = crate::host::Host::for_test("fold", "", dir.path());
		let mut host = host;
		host.set_test_var("LC_ALL", name);
		host.set_test_var("LOCPATH", locales.to_str().unwrap());
		host
	};
	let ctype = shell("de_DE@partial;ctype");
	assert!(!crate::locale::ctype_is_utf8(&ctype), "a locale with no LC_NUMERIC leaves fold in C");
	let numeric = shell("de_DE@partial;numeric");
	assert_eq!(
		crate::locale::numeric_symbols(&numeric),
		crate::locale::NumericSymbols::C,
		"a locale with no LC_CTYPE leaves sort in C"
	);
	// The control: the same generation with every category kept does
	// initialise, and its numerics are the locale's.
	let whole = "de_DE@whole;valid";
	let built = Command::new("localedef")
		.args(["-i", "de_DE", "-f", "UTF-8"])
		.arg(locales.join(whole))
		.output()
		.is_ok_and(|built| built.status.success());
	if built {
		assert_ne!(crate::locale::numeric_symbols(&shell(whole)), crate::locale::NumericSymbols::C, "{whole}");
	}
}

/// Another reaper in this process must not turn the query into a signal
/// aimed at whoever took the utility's number.
///
/// The query holds the child by a handle rather than by number, so a
/// competing `waitpid(-1)` can take the child away from it — the query then
/// reports — but nothing it does afterwards reaches a recycled number.
#[cfg(target_os = "linux")]
#[test]
fn a_competing_reaper_does_not_turn_the_query_into_a_stray_signal() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let shell_path = locales.to_str().unwrap().to_owned();
	let env = move |key: &str| (key == "LOCPATH").then(|| shell_path.clone());
	let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
	let reaper = {
		let stop = std::sync::Arc::clone(&stop);
		std::thread::spawn(move || {
			while !stop.load(std::sync::atomic::Ordering::Relaxed) {
				// SAFETY: a non-blocking wait for any child of this process.
				unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
			}
		})
	};
	let answers: Vec<_> =
		(0..20).map(|_| crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, None)).collect();
	stop.store(true, std::sync::atomic::Ordering::Relaxed);
	reaper.join().unwrap();
	for answer in &answers {
		assert!(
			matches!(answer, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1")
				|| matches!(answer, crate::locale::Codeset::Unasked(_)),
			"{answer:?}"
		);
	}
	// Nothing is left for the kernel to carry: every query either reaped
	// its own child or never started one.
	assert_no_task_has_children(|task| fs::read_to_string(task.join("children")));
}

/// Fails when any task of this process has a child, as each task's
/// `/proc/self/task/<tid>/children` lists them; `read` reads one task's
/// `children` file (a test of this function hooks it).
///
/// The children of *every* task, because a query runs on a worker and
/// `/proc/self/task/<pid>` is the main thread's; and a list that cannot be
/// read, other than one whose task has gone, is a failure, not an empty one.
///
/// Every read is checked, not only the last pass's. A thread that exits
/// hands its children to a live thread of the same process, the group
/// leader while it lives (`forget_original_parent` in `kernel/exit.c`). So
/// within one pass a child can move from a worker not yet read to the main
/// thread already read, and that pass sees it nowhere. The pass before it
/// read the child under the worker, unless the worker was new, which changes
/// the listing; and once moved, the child stays on the main thread, which
/// every pass reads. The check therefore ends only after two passes in a row
/// in which every task was read and the listing did not change from before
/// the pass to after it.
#[cfg(target_os = "linux")]
fn assert_no_task_has_children(mut read: impl FnMut(&Path) -> std::io::Result<String>) {
	const MAX_PASSES: usize = 10_000;
	let list = || -> Vec<std::ffi::OsString> {
		let mut names: Vec<_> = fs::read_dir("/proc/self/task")
			.expect("this process's task list")
			.map(|task| task.expect("a task of this process").file_name())
			.collect();
		names.sort();
		names
	};
	let mut previous_quiet: Option<Vec<std::ffi::OsString>> = None;
	for _ in 0..MAX_PASSES {
		let before = list();
		let mut every_task_read = true;
		for name in &before {
			match read(&Path::new("/proc/self/task").join(name)) {
				Ok(children) => {
					assert!(
						children.trim().is_empty(),
						"children left behind by {}: {children}",
						Path::new(name).display()
					);
				},
				Err(error) if task_has_gone(&error) => every_task_read = false,
				Err(error) => panic!("the children of task {}: {error:?}", Path::new(name).display()),
			}
		}
		let after = list();
		let quiet = every_task_read && before == after;
		if quiet && previous_quiet.as_ref() == Some(&after) {
			return;
		}
		previous_quiet = quiet.then_some(after);
		std::thread::yield_now();
	}
	panic!("this process's task list did not hold still for two passes in {MAX_PASSES} passes");
}

/// Whether reading a task's `children` failed because the task has gone:
/// `ENOENT` on Linux, which no longer finds its directory, or `ESRCH` on
/// gVisor, which answers so for a task it has destroyed (`taskInode.Lookup`
/// and `newTaskInode` in `pkg/sentry/fsimpl/proc/task.go`).
#[cfg(target_os = "linux")]
fn task_has_gone(error: &std::io::Error) -> bool {
	error.kind() == std::io::ErrorKind::NotFound || error.raw_os_error() == Some(libc::ESRCH)
}

/// [`assert_no_task_has_children`] reads a task that has gone as gone, as
/// Linux reports it (`ENOENT`) and as gVisor does (`ESRCH`), without losing
/// the check: a pass in which a task has gone is void, so a child listed in
/// that same pass is still reported. Any other error reading a task's
/// children is a failure that names the error.
#[cfg(target_os = "linux")]
#[test]
fn a_task_that_has_gone_is_read_as_gone_on_either_kernel() {
	if !crate::own_process::own_process() {
		return;
	}
	let why_of = |caught: Box<dyn std::any::Any + Send>| {
		caught
			.downcast_ref::<String>()
			.cloned()
			.or_else(|| caught.downcast_ref::<&str>().map(|text| (*text).to_owned()))
			.unwrap_or_default()
	};
	for gone in [libc::ENOENT, libc::ESRCH] {
		// With nothing left behind, the walk ends: the task that has gone
		// voids its pass, and the passes after it read every task.
		let mut first = true;
		assert_no_task_has_children(|task| {
			if std::mem::take(&mut first) {
				return Err(std::io::Error::from_raw_os_error(gone));
			}
			fs::read_to_string(task.join("children"))
		});
		// And a child listed in the same pass is still reported, so reading a
		// task as gone cannot be a way of passing the check.
		let left = std::panic::catch_unwind(|| {
			let mut first = true;
			assert_no_task_has_children(|_| {
				if std::mem::take(&mut first) {
					return Err(std::io::Error::from_raw_os_error(gone));
				}
				Ok("4242 ".to_owned())
			});
		});
		let why = left.err().map_or_default(why_of);
		assert!(
			why.contains("children left behind"),
			"a child listed in the pass of a task that has gone ({gone}) was not reported: {why:?}"
		);
	}
	// A pass in which a task has gone proves nothing, because a child can be
	// invisible to it: it moves from a task the pass has not read to one it
	// has. Such a pass must not count towards the two the walk ends on. Here
	// the first task of each of the first two passes has gone and nothing is
	// listed anywhere; from the third pass on a child is listed. A walk that
	// counted those two passes would have returned before the child showed.
	for gone in [libc::ENOENT, libc::ESRCH] {
		let first_task = {
			let mut names: Vec<std::ffi::OsString> = fs::read_dir("/proc/self/task")
				.unwrap()
				.map(|task| task.unwrap().file_name())
				.collect();
			names.sort();
			names.remove(0)
		};
		let left = std::panic::catch_unwind(|| {
			let mut pass = 0_usize;
			assert_no_task_has_children(|task| {
				let starts_a_pass = task.file_name() == Some(first_task.as_os_str());
				if starts_a_pass {
					pass += 1;
				}
				if pass <= 2 {
					// The pass a task has gone from, with no child anywhere.
					return if starts_a_pass {
						Err(std::io::Error::from_raw_os_error(gone))
					} else {
						Ok(String::new())
					};
				}
				Ok("4242 ".to_owned())
			});
		});
		let why = left.err().map_or_default(why_of);
		assert!(
			why.contains("children left behind"),
			"the walk ended on two passes a task had gone from ({gone}), before a child showed: \
			 {why:?}"
		);
	}
	let refused = std::panic::catch_unwind(|| {
		assert_no_task_has_children(|_| Err(std::io::Error::from_raw_os_error(libc::EACCES)));
	});
	let why = refused.err().map_or_default(why_of);
	assert!(
		why.contains("the children of task") && why.contains("PermissionDenied"),
		"a list refused with EACCES was not reported as a failed read naming the error: {why:?}"
	);
}

/// [`assert_no_task_has_children`] catches the holder's child before transfer
/// and after the holder exits and hands it to another task. The transfer read
/// opens the holder's list before it exits and reads it afterwards, when empty.
#[cfg(target_os = "linux")]
#[test]
fn a_child_handed_to_a_task_already_read_is_still_caught() {
	if !crate::own_process::own_process() {
		return;
	}
	let (exit_tx, exit_rx) = std::sync::mpsc::channel::<()>();
	let (ids_tx, ids_rx) = std::sync::mpsc::channel();
	let holder = std::thread::spawn(move || {
		let child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
		// SAFETY: gettid has no preconditions.
		let tid = unsafe { libc::gettid() };
		ids_tx.send((tid, child.id())).unwrap();
		// The kernel keeps the child, under this thread, until this thread exits.
		std::mem::forget(child);
		let _ = exit_rx.recv();
	});
	let (holder_tid, child_pid) = ids_rx.recv().unwrap();
	let holder_name = holder_tid.to_string();
	let child_name = child_pid.to_string();
	let holder_task = Path::new("/proc/self/task").join(&holder_name);
	let child_listed_elsewhere = || {
		fs::read_dir("/proc/self/task").unwrap().flatten().any(|task| {
			task.file_name().to_str() != Some(holder_name.as_str())
				&& fs::read_to_string(task.path().join("children"))
					.is_ok_and(|children| children.split_whitespace().any(|c| c == child_name))
		})
	};
	let mut holder = Some(holder);
	let mut exit_tx = Some(exit_tx);
	let caught_before_transfer = std::panic::catch_unwind(|| {
		assert_no_task_has_children(|task| fs::read_to_string(task.join("children")));
	});
	let mut transfer_read = false;
	let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
		assert_no_task_has_children(|task| {
			if task != holder_task {
				return fs::read_to_string(task.join("children"));
			}
			// The newest tid normally sorts last among tids with the same
			// number of digits. Then the child moves to a task already read;
			// otherwise a later read can see it. Open the holder's list, let
			// the holder exit and hand its child on, then read the list it
			// opened.
			let mut file = fs::File::open(task.join("children"))?;
			if let Some(exit) = exit_tx.take() {
				exit.send(()).unwrap();
			}
			if let Some(holder) = holder.take() {
				holder.join().unwrap();
			}
			let moved = (0..1_000_000).any(|_| {
				std::thread::yield_now();
				child_listed_elsewhere()
			});
			assert!(moved, "the holder's child was not handed to another task");
			let mut children = String::new();
			std::io::Read::read_to_string(&mut file, &mut children)?;
			assert!(children.trim().is_empty(), "the exited holder still listed children: {children}");
			transfer_read = true;
			Ok(children)
		});
	}));
	if let Some(exit) = exit_tx.take() {
		exit.send(()).unwrap();
	}
	if let Some(holder) = holder.take() {
		holder.join().unwrap();
	}
	// SAFETY: the child is this process's own; kill and reap it.
	unsafe {
		libc::kill(child_pid as libc::pid_t, libc::SIGKILL);
		libc::waitpid(child_pid as libc::pid_t, std::ptr::null_mut(), 0);
	}
	assert!(caught_before_transfer.is_err(), "the holder's child was not caught before transfer");
	assert!(transfer_read, "the holder's empty children list was not read after transfer");
	assert!(caught.is_err(), "a child handed to a task already read was not caught");
}

/// Every caller of [`crate::locale::locale_loadable`] models
/// `setlocale(CATEGORY, "")`, which takes a name whole where `newlocale`
/// splits one carrying a `;` per category — and asks about the category it
/// was given, which a codeset cannot report on.
///
/// Measured: with no data named `LC_CTYPE=C;LC_TIME=C.UTF-8` the reference
/// reports `ANSI_X3.4-1968` and `fold -w1` splits the two bytes of `é`,
/// while `newlocale` loads that name and its `.UTF-8` tail reads as a UTF-8
/// locale; data literally named `astra;latin` loads as Latin-1 for the
/// reference while `newlocale` refuses it; and a German locale generated
/// against the ASCII charmap loads with a decimal comma while its codeset
/// is the C locale's, so reading loadability off `charmap` called its
/// numerics absent.
#[cfg(target_os = "linux")]
#[test]
fn a_composite_looking_name_is_loadable_only_as_the_reference_loads_it() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let mut copy = Command::new("cp");
	copy.arg("-a").arg(locales.join(SHELL_ONLY_LOCALE)).arg(locales.join("astra;latin"));
	assert!(copy.output().unwrap().status.success());
	// A locale whose charset is the C locale's but whose numerics are not.
	let ascii = "de_DE@ascii;valid";
	let built = Command::new("localedef")
		.args(["-i", "de_DE", "-f", "ANSI_X3.4-1968"])
		.arg(locales.join(ascii))
		.output()
		.is_ok_and(|built| built.status.success());
	// SAFETY: this test has a process of its own (`own_process`), and nothing else in
	// it reads `LOCPATH` concurrently.
	unsafe { std::env::set_var("LOCPATH", &locales) };
	let absent = crate::locale::locale_loadable("LC_CTYPE=C;LC_TIME=C.UTF-8", libc::LC_CTYPE_MASK);
	let present = crate::locale::locale_loadable("astra;latin", libc::LC_CTYPE_MASK);
	let numerics = built.then(|| crate::locale::locale_loadable(ascii, libc::LC_NUMERIC_MASK));
	let (utf8, _) = crate::host::Host::for_test("rsync", "", dir.path());
	let mut utf8 = utf8;
	utf8.set_test_var("LC_CTYPE", "LC_CTYPE=C;LC_TIME=C.UTF-8");
	let reads_as_utf8 = crate::locale::ctype_is_utf8(&utf8);
	// SAFETY: as above.
	unsafe { std::env::remove_var("LOCPATH") };
	assert!(!absent, "a name with no data of its own is not loadable");
	assert!(present, "data literally named with a semicolon is loadable");
	assert_ne!(numerics, Some(false), "an ASCII-charset locale still has its own numerics");
	assert!(!reads_as_utf8, "a name that loads nothing is not a UTF-8 locale");
}

/// A lock another thread of this process holds must not reach the lookup.
///
/// glibc takes one lock for every locale load, and a lookup that forks
/// inherits it held by a thread the child does not have: the child then
/// waits for it for ever. With `SIGALRM` blocked in the calling thread — as
/// it is inside that signal's own handler — the child inherits the mask too,
/// so even an alarm it set for itself cannot end the wait. Nothing here
/// loads a locale in this process or in a copy of it, so the lock is not
/// this lookup's business at all.
#[cfg(target_os = "linux")]
#[test]
fn a_locale_lock_another_thread_holds_does_not_reach_the_lookup() {
	use std::sync::mpsc;
	use std::time::{Duration, Instant};

	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	// A locale whose `LC_CTYPE` is a FIFO nobody writes to: the thread that
	// loads it blocks in `open` with glibc's locale lock held.
	let blocking = dir.path().join("blocking");
	fs::create_dir_all(blocking.join("omp_rsync_fifo")).unwrap();
	let fifo = blocking.join("omp_rsync_fifo/LC_CTYPE");
	nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::from_bits_truncate(0o600)).unwrap();
	// SAFETY: this test has a process of its own (`own_process`), and nothing else in it
	// reads `LOCPATH` concurrently. libc reads it from the process
	// environment, so this is the only way to aim the holding thread at the
	// FIFO.
	unsafe { std::env::set_var("LOCPATH", &blocking) };
	let (started, holding) = mpsc::channel();
	let holder = std::thread::spawn(move || {
		// SAFETY: gettid takes no arguments.
		started.send(unsafe { libc::gettid() }).unwrap();
		// SAFETY: a valid NUL-terminated name; the call blocks and the handle,
		// if it ever returns one, is leaked with the thread.
		unsafe { libc::newlocale(libc::LC_CTYPE_MASK, c"omp_rsync_fifo".as_ptr(), std::ptr::null_mut()) };
	});
	// `newlocale` takes the lock before it opens the locale's files (glibc
	// 2.39 and 2.41 `locale/newlocale.c:161`, then `loadlocale.c`'s open),
	// and the open of the FIFO is where it sleeps: the thread asleep (`S`)
	// after it sent its id holds the lock. A query started before that
	// passes without the lock held, which a fixed sleep allowed under load.
	let holder_tid = holding.recv().unwrap();
	let stat = format!("/proc/self/task/{holder_tid}/stat");
	let deadline = Instant::now() + Duration::from_secs(30);
	let ended = "newlocale returned: the holding thread never waited in its open of the FIFO";
	loop {
		assert!(!holder.is_finished(), "{ended}");
		let state = match fs::read_to_string(&stat) {
			Ok(state) => state,
			// The thread's directory goes only once the thread has ended: Linux
			// then answers ENOENT and gVisor ESRCH (`task_has_gone`). Any other
			// error is named below.
			Err(error) if task_has_gone(&error) && holder.is_finished() => panic!("{ended}"),
			Err(error) => panic!("{stat}: {error}"),
		};
		if state.rsplit_once(") ").is_some_and(|(_, rest)| rest.starts_with('S')) {
			break;
		}
		assert!(
			Instant::now() < deadline,
			"the holding thread was not asleep in its open of the FIFO in 30 s: {state}"
		);
		std::thread::sleep(Duration::from_millis(1));
	}

	let (answered, answer) = mpsc::channel();
	let shell_path = locales.to_str().unwrap().to_owned();
	std::thread::spawn(move || {
		let mut alarm = nix::sys::signal::SigSet::empty();
		alarm.add(nix::sys::signal::SIGALRM);
		alarm.thread_block().unwrap();
		let env = move |key: &str| (key == "LOCPATH").then(|| shell_path.clone());
		let _ = answered.send(format!("{:?}", crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, None)));
	});
	let codeset = answer.recv_timeout(Duration::from_secs(10));
	// Let the holding thread out of `open` before the directory goes.
	let _ = std::fs::OpenOptions::new().write(true).open(&fifo);
	// SAFETY: as above.
	unsafe { std::env::remove_var("LOCPATH") };
	assert_eq!(codeset.as_deref(), Ok("Loaded(\"ISO-8859-1\")"));
}

/// The lookup must spend no descriptor the answer does not need.
///
/// Measured with `RLIMIT_NOFILE=5`, which leaves two free: the reference
/// reports `ISO-8859-1`, while a lookup whose child keeps both ends of its
/// own result pipe has none left for the locale data and reports nothing.
/// Two free descriptors are exactly what the answer pipe costs here, and the
/// child that reads the locale keeps none of them.
#[cfg(target_os = "linux")]
#[test]
fn a_descriptor_limit_with_two_to_spare_still_answers() {
	use std::os::fd::{FromRawFd as _, OwnedFd};

	use nix::sys::resource::{Resource, getrlimit, setrlimit};

	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let shell_path = locales.to_str().unwrap().to_owned();
	let env = move |key: &str| (key == "LOCPATH").then(|| shell_path.clone());
	let (soft, hard) = getrlimit(Resource::RLIMIT_NOFILE).unwrap();
	let open = u64::try_from(fs::read_dir("/proc/self/fd").unwrap().count()).unwrap();
	// A limit just above what is open now, so filling it costs nothing.
	setrlimit(Resource::RLIMIT_NOFILE, open + 8, hard).unwrap();
	let mut burned: Vec<OwnedFd> = Vec::new();
	loop {
		// SAFETY: duplicating a descriptor this process owns until the limit
		// refuses; each result is owned here and closed below.
		let spare = unsafe { libc::dup(0) };
		if spare < 0 {
			break;
		}
		// SAFETY: `spare` is a fresh descriptor nothing else owns.
		burned.push(unsafe { OwnedFd::from_raw_fd(spare) });
	}
	// Give back exactly two: the answer pipe fits, and nothing else does.
	burned.truncate(burned.len().saturating_sub(2));
	let answer = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, None);
	drop(burned);
	setrlimit(Resource::RLIMIT_NOFILE, soft, hard).unwrap();
	assert!(matches!(&answer, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1"), "{answer:?}");
}

/// A second locale under `<dir>/<name>`, in `codeset`. `None` on a host
/// without locale sources (and a skip line for the calling test).
#[cfg(target_os = "linux")]
fn generated_locale(dir: &Path, name: &str, codeset: &str) -> Option<PathBuf> {
	fs::create_dir_all(dir.join(name)).unwrap();
	let built = Command::new("localedef").args(["-i", "en_US", "-f", codeset]).arg(dir.join(name)).output();
	localedef_built(built, &format!("en_US {codeset}")).then(|| dir.to_path_buf())
}

/// A directory name is not a list element: a working directory holding a
/// `:` has no spelling inside `LOCPATH`, so nothing may try to give it one.
///
/// Measured from a cwd named `with:colon` holding a `locales` symlink: the
/// reference reports `ISO-8859-1` for `LOCPATH=locales`, for `LOCPATH=.`,
/// and for the mixed list, and rsync 3.5.1 prints `ünï.txt` in each.
#[cfg(target_os = "linux")]
#[test]
fn a_colon_in_the_working_directory_is_not_a_list_separator() {
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let Some(utf8) = generated_locale(&dir.path().join("utf8"), SHELL_ONLY_LOCALE, "UTF-8") else { return };
	let cwd = dir.path().join("with:colon");
	fs::create_dir_all(&cwd).unwrap();
	std::os::unix::fs::symlink(&locales, cwd.join("locales")).unwrap();
	std::os::unix::fs::symlink(locales.join(SHELL_ONLY_LOCALE), cwd.join(SHELL_ONLY_LOCALE)).unwrap();
	let (host, _) = crate::host::Host::for_test("rsync", "", &cwd);
	let child = host.child_env();
	// The last one puts a UTF-8 locale of the same name second in the list,
	// so a lookup that loses the relative entry answers `UTF-8` rather than
	// merely falling back to C.
	for path in ["locales".to_owned(), ".".to_owned(), format!("locales:{}", utf8.display())] {
		let env = |key: &str| (key == "LOCPATH").then(|| path.clone());
		let answer = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, Some(&child));
		assert!(
			matches!(&answer, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1"),
			"{path}: {answer:?}"
		);
	}
}

/// A working directory the shell is in but that no longer exists keeps a
/// parent in the kernel that its vanished pathname does not: the reference
/// resolves `../locales` from it and this cannot. An answer from somewhere
/// else is not that answer, so the lookup says so instead of giving one —
/// and `./../` reaches that parent exactly as `../` does, so no reading of
/// the entries can stand in for entering the directory.
#[cfg(target_os = "linux")]
#[test]
fn a_vanished_working_directory_is_reported_rather_than_guessed() {
	let dir = tempfile::tempdir().unwrap();
	if shell_only_locale(dir.path()).is_none() {
		return;
	}
	for path in ["../locales", "./../locales", "././../locales"] {
		let cwd = dir.path().join(path.replace(['.', '/'], "-"));
		fs::create_dir_all(&cwd).unwrap();
		let (host, _) = crate::host::Host::for_test("rsync", "", &cwd);
		let child = host.child_env();
		fs::remove_dir(&cwd).unwrap();
		let env = |key: &str| (key == "LOCPATH").then(|| path.to_owned());
		let answer = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, Some(&child));
		assert!(matches!(&answer, crate::locale::Codeset::Unasked(_)), "{path}: {answer:?}");
	}
}

/// A utility that does not answer whole, or does not finish, has not
/// answered. A byte cap bounds what is stored, not what it means.
#[cfg(target_os = "linux")]
#[test]
fn a_locale_utility_that_misbehaves_is_reported() {
	let dir = tempfile::tempdir().unwrap();
	let env = |_: &str| None;
	let cases: [(&str, &str, &str); 7] = [
		("plain", "printf 'ISO-8859-1\\n'\n", ""),
		("status", "printf 'UTF-8\\n'\nexit 7\n", "exited with status 7"),
		("signal", "printf 'UTF-8\\n'\nkill -9 $$\n", "ended on signal 9"),
		("diagnostic-first", "printf 'warning: alien\\nUTF-8\\n'\n", "where one codeset was due"),
		("nul", "printf 'UTF-8\\000junk\\n'\n", "where one codeset was due"),
		("flood", "dd if=/dev/zero bs=1024 count=4096 2>/dev/null | tr '\\\\0' 'X'\n", "wrote more than"),
		("closes-and-lingers", "printf 'UTF-8\\n'\nexec 1>&-\nsleep 30\n", "was ended before it finished"),
	];
	for (name, body, expected) in cases {
		let program = dir.path().join(name);
		crate::testprog::write(&program, &format!("#!/bin/sh\n{body}"));
		let answer = crate::locale::codeset_from_utility_for_test(&program, "C.UTF-8", &env);
		match (&answer, expected) {
			(crate::locale::Codeset::Loaded(codeset), "") => assert_eq!(codeset, "ISO-8859-1", "{name}"),
			(crate::locale::Codeset::Unasked(why), _) if !expected.is_empty() => {
				assert!(why.contains(expected), "{name}: {why}");
			},
			_ => panic!("{name}: {answer:?}"),
		}
	}
}

/// A child forked while the utility is written, as another test's thread
/// can fork at any time, keeps no hold on it: here one is forked in the
/// middle of the write and lives until the query has run. When these tests
/// wrote their utilities themselves (`fs::write`), such a child kept the
/// write descriptor, the kernel refused to run the utility ("Text file
/// busy"), and the query refused with exit status 126: one whole-crate run
/// in a runc Job failed so.
#[cfg(target_os = "linux")]
#[test]
fn a_child_forked_while_the_utility_is_written_leaves_it_runnable() {
	use crate::testprog::{LINGER, LINGERING, end_lingering};

	let dir = tempfile::tempdir().unwrap();
	let program = dir.path().join("locale");
	LINGER.set(true);
	crate::testprog::write(&program, "#!/bin/sh\nprintf 'ISO-8859-1\\n'\n");
	LINGER.set(false);
	let lingering = LINGERING.get().expect("a child was forked during the write");
	let answer = crate::locale::codeset_from_utility_for_test(&program, "C.UTF-8", &|_| None);
	// Read before `end_lingering` reaps it: a child that exited early is a
	// zombie until then, which `kill(pid, 0)` would still count as alive.
	let (state, _) = state_and_threads(lingering);
	end_lingering();
	assert!(
		!matches!(state, b'Z' | b'X' | b'?'),
		"the child forked during the write did not run on while the query ran: state {}",
		char::from(state)
	);
	assert!(matches!(&answer, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1"), "{answer:?}");
}

/// Nothing the utility leaves in its process group outlives the query,
/// whether it answered or not: a descendant that closes the answer pipe and
/// sleeps used to survive, because the normal-exit path returned without
/// sweeping the group. One that calls `setsid` leaves the group and is
/// beyond this.
#[cfg(target_os = "linux")]
#[test]
fn a_descendant_of_the_utility_does_not_outlive_the_query() {
	let dir = tempfile::tempdir().unwrap();
	let descendant = query_leaving_a_descendant(dir.path());
	assert_ended(descendant);
}

/// The same on a kernel before Linux 6.9, which cannot signal a process
/// group through a handle: there each member of the group is signalled
/// through a handle of its own. The test thread sees such a kernel
/// ([`as_linux_6_8`]), whatever kernel it runs on; GitHub's Ubuntu runners
/// run 6.8, where the descendant survived every query.
#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
#[test]
fn a_descendant_of_the_utility_does_not_outlive_the_query_before_linux_6_9() {
	as_linux_6_8();
	let dir = tempfile::tempdir().unwrap();
	let descendant = query_leaving_a_descendant(dir.path());
	assert_ended(descendant);
}

/// Before Linux 6.9 the group's members are found by its number, so a group
/// whose utility was reaped elsewhere — another thread's `waitpid(-1)` can
/// do that — is not one the query may touch: the number may be anyone's by
/// then. A member of such a group is left alone, and the same member of a
/// group whose utility is still unreaped is ended.
#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
#[test]
fn a_group_whose_utility_was_reaped_elsewhere_is_left_alone_before_linux_6_9() {
	use std::io::BufRead as _;
	use std::os::fd::FromRawFd as _;
	use std::os::unix::process::CommandExt as _;

	/// The utility, ended with its group however the test ends: a step that
	/// failed before the cleanup below left the utility and its member
	/// running, a `sleep 30` each. The group is signalled only while the
	/// utility is unreaped, so its number is still the utility's own.
	struct Utility(std::process::Child);
	impl std::ops::Deref for Utility {
		type Target = std::process::Child;

		fn deref(&self) -> &std::process::Child {
			&self.0
		}
	}
	impl std::ops::DerefMut for Utility {
		fn deref_mut(&mut self) -> &mut std::process::Child {
			&mut self.0
		}
	}
	impl Drop for Utility {
		fn drop(&mut self) {
			if let (Ok(None), Ok(group @ 1..)) =
				(self.0.try_wait(), libc::pid_t::try_from(self.0.id()))
			{
				// SAFETY: the group this test's own unreaped child leads; a
				// signal is all it does.
				unsafe { libc::killpg(group, libc::SIGKILL) };
			}
			let _ = self.0.kill();
			let _ = self.0.wait();
		}
	}

	as_linux_6_8();
	for reaped_elsewhere in [true, false] {
		// The utility leads its own group and leaves a member in it.
		let mut utility = Utility(
			Command::new("/bin/sh")
				.args(["-c", "sleep 30 & echo $!; exec sleep 30"])
				.process_group(0)
				.stdout(std::process::Stdio::piped())
				.spawn()
				.unwrap(),
		);
		let number = libc::pid_t::try_from(utility.id()).unwrap();
		let mut line = String::new();
		std::io::BufReader::new(utility.stdout.take().unwrap()).read_line(&mut line).unwrap();
		let member: i32 = line.trim().parse().unwrap();
		// The member is signalled only once its `execve` of `sleep` is done.
		// gVisor discards every stop signal still queued when a process
		// reaches its new image (`pkg/sentry/kernel/task_exec.go`,
		// `execveWithImage`, its `endGroupStopLocked`); Linux keeps it
		// pending. A `SIGSTOP` sent in that window was lost, and a member
		// left alone read `S`: on gVisor, 170 of 500 sent right after the
		// fork were lost, none on runc. gVisor names the process `sleep` only
		// once past that point, and none of 500 sent after that was lost.
		let comm = format!("/proc/{member}/comm");
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
		let running = loop {
			if fs::read_to_string(&comm).is_ok_and(|name| name.trim_end() == "sleep") {
				break Ok(());
			}
			let (state, _) = state_and_threads(member);
			if matches!(state, b'Z' | b'X' | b'?') {
				break Err(format!("ended before it ran sleep: state {}", char::from(state)));
			}
			if std::time::Instant::now() >= deadline {
				break Err("did not run sleep within 30 s".to_owned());
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		};
		if let Err(why) = running {
			// SAFETY: the test cleans up what it started.
			unsafe { libc::kill(member, libc::SIGKILL) };
			let _ = utility.kill();
			let _ = utility.wait();
			panic!("the member {member} {why}");
		}
		// SAFETY: a handle on this test's own unreaped child, owned from here.
		let opened = unsafe { libc::syscall(libc::SYS_pidfd_open, number, 0) };
		let fd = libc::c_int::try_from(opened).unwrap();
		assert!(fd >= 0, "pidfd_open of {number}: {}", std::io::Error::last_os_error());
		// SAFETY: `fd` is the descriptor `pidfd_open` just opened for this test
		// (not -1, checked above). Nothing else in this process has its number,
		// so the `OwnedFd` is its one owner and closes it once.
		let handle = super::ChildHandle(unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) }, number);
		if reaped_elsewhere {
			utility.kill().unwrap();
			utility.wait().unwrap();
		}
		handle.end_group();
		if reaped_elsewhere {
			// A process a `SIGKILL` has reached takes no later signal: Linux
			// marks it exiting as the `SIGKILL` is sent and then drops what
			// follows (7.0 `kernel/signal.c:1003-1017`, `:877-883`), and gVisor
			// stops no thread group that is exiting. So a member
			// left alone takes this stop and reads `T`; one that was ended
			// never does, and reads `Z` or `X` until it is reaped, then
			// nothing. A sleep and then `kill(member, 0)` passed for such a
			// zombie.
			// SAFETY: a stop for this test's own process, ended below.
			unsafe { libc::kill(member, libc::SIGSTOP) };
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
			let (state, in_time) = loop {
				let (state, _) = state_and_threads(member);
				if matches!(state, b'T' | b'Z' | b'X' | b'?') {
					break (state, true);
				}
				if std::time::Instant::now() >= deadline {
					break (state, false);
				}
				std::thread::sleep(std::time::Duration::from_millis(1));
			};
			// A signal `end_group` handed to another thread lands later, and a
			// `SIGKILL` ends a stopped member: so the state is read again
			// after a window. 200 ms is the claim's time, the window the old
			// check gave: a signal sent later than that is not seen.
			let later = if state == b'T' {
				std::thread::sleep(std::time::Duration::from_millis(200));
				state_and_threads(member).0
			} else {
				state
			};
			// SAFETY: the test cleans up what it started.
			unsafe { libc::kill(member, libc::SIGKILL) };
			assert!(
				in_time,
				"the member neither stopped nor ended within 30 s of its SIGSTOP: state {}",
				char::from(state)
			);
			assert_eq!(
				char::from(state),
				'T',
				"a member of a group whose utility was reaped elsewhere was signalled: it did not stop"
			);
			assert_eq!(
				char::from(later),
				'T',
				"a member of a group whose utility was reaped elsewhere was signalled after end_group \
				 returned"
			);
		} else {
			utility.wait().unwrap();
			assert_ended(member);
		}
	}
}

/// Before Linux 6.9, a member whose main thread has exited while another of
/// its threads runs is ended too: its `stat` reads `Z`, as a true zombie's
/// does, and the walk used to skip it, so it outlived the query
/// (a review of `77e857a4`). A true zombie in the group is still
/// skipped: it has ended, and only its parent's wait removes it.
///
/// The utility, the member and the zombie are this test's children, so the
/// test reaps each and sees how it ended, and ends and reaps whatever is left
/// if it fails. It runs in a process of its own, where the member and the
/// zombie are forked from a process of two threads.
#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
#[test]
fn a_member_whose_main_thread_exited_is_ended_before_linux_6_9() {
	use std::os::fd::FromRawFd as _;
	use std::os::unix::process::CommandExt as _;

	if !crate::own_process::own_process() {
		return;
	}
	as_linux_6_8();
	let utility = Command::new("/bin/sh").args(["-c", "exec sleep 30"]).process_group(0).spawn().unwrap();
	let group = libc::pid_t::try_from(utility.id()).unwrap();
	let mut children = Children { utility, forked: Vec::new() };
	let member = children.fork_into(group, true, None);
	let zombie = children.fork_into(group, false, None);
	// The premise, as `/proc` shows it: both read `Z`, and only the member
	// has a thread left.
	let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
	while (state_and_threads(member), state_and_threads(zombie)) != ((b'Z', 2), (b'Z', 1)) {
		assert!(
			std::time::Instant::now() < deadline,
			"premise: member {:?}, zombie {:?}",
			state_and_threads(member),
			state_and_threads(zombie)
		);
		std::thread::sleep(std::time::Duration::from_millis(10));
	}
	assert!(!super::live_member(zombie, group), "a true zombie counts as a live member");
	// SAFETY: a handle on this test's own unreaped child, owned from here.
	let opened = unsafe { libc::syscall(libc::SYS_pidfd_open, group, 0) };
	let fd = libc::c_int::try_from(opened).unwrap();
	assert!(fd >= 0, "pidfd_open of {group}: {}", std::io::Error::last_os_error());
	// SAFETY: `fd` is the descriptor `pidfd_open` just opened for this test (not
	// -1, checked above). Nothing else in this process has its number, so the
	// `OwnedFd` is its one owner and closes it once.
	let handle = super::ChildHandle(unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) }, group);
	handle.end_group();
	let ended = children.reap_within(member, std::time::Duration::from_secs(2));
	assert_eq!(children.reap_within(zombie, std::time::Duration::from_secs(2)), Some(0), "the zombie's exit status");
	// A raw wait status equal to the signal number: ended by `SIGKILL`.
	assert_eq!(ended, Some(libc::SIGKILL), "the member whose main thread exited outlived end_group");
}

/// A member whose main thread exited while another of its threads runs
/// reads as live, and a true zombie as gone, whatever their names: `status`,
/// where the thread count is read, carries the name on its first line, and a
/// name that is no UTF-8 (the kernel cuts it at 15 bytes, inside a character
/// too) must not hide the count. Both are this test's children, named
/// `\xe8x`, in the group of a stand-in utility.
#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
#[test]
fn a_member_whose_name_is_no_utf8_is_read() {
	use std::os::unix::process::CommandExt as _;

	if !crate::own_process::own_process() {
		return;
	}
	let name = c"\xe8x";
	let utility = Command::new("/bin/sh").args(["-c", "exec sleep 30"]).process_group(0).spawn().unwrap();
	let group = libc::pid_t::try_from(utility.id()).unwrap();
	let mut children = Children { utility, forked: Vec::new() };
	let member = children.fork_into(group, true, Some(name));
	let zombie = children.fork_into(group, false, Some(name));
	let named = |number: libc::pid_t| fs::read(format!("/proc/{number}/comm")).ok().as_deref() == Some(&b"\xe8x\n"[..]);
	// The premise, as `/proc` shows it: both are named so and read `Z`, and
	// only the member has a thread left.
	let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
	while !named(member)
		|| !named(zombie)
		|| (state_and_threads(member), state_and_threads(zombie)) != ((b'Z', 2), (b'Z', 1))
	{
		assert!(
			std::time::Instant::now() < deadline,
			"premise: member {:?} named {}, zombie {:?} named {}",
			state_and_threads(member),
			named(member),
			state_and_threads(zombie),
			named(zombie)
		);
		std::thread::sleep(std::time::Duration::from_millis(10));
	}
	assert!(super::live_member(member, group), "the member named \\xe8x whose main thread exited reads as gone");
	assert!(!super::live_member(zombie, group), "the true zombie named \\xe8x reads as live");
}

/// What [`a_member_whose_main_thread_exited_is_ended_before_linux_6_9`] and
/// [`a_member_whose_name_is_no_utf8_is_read`] started: on drop, whatever is
/// not reaped yet is killed and reaped, so a failure leaves nothing holding
/// the output its own process is read by.
#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
struct Children {
	utility: std::process::Child,
	/// Forked children not reaped yet.
	forked:  Vec<libc::pid_t>,
}

#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
impl Children {
	/// Forks a child of this test into the process group `group`. With
	/// `name`, the child first names itself so (`PR_SET_NAME`). With
	/// `main_thread_exits`, the child starts a thread that sleeps and then
	/// ends its main thread alone with the raw `exit` system call (not
	/// `exit_group`), which leaves the process as `pthread_exit` would;
	/// `pthread_exit` itself unwinds, and its unwind would run this test's
	/// frames in the child. Without it, the child exits 0 at once and stays
	/// a zombie until this test reaps it. The child makes only
	/// async-signal-safe calls and `pthread_create`, which glibc's `fork`
	/// leaves usable, and never returns into this test.
	fn fork_into(
		&mut self,
		group: libc::pid_t,
		main_thread_exits: bool,
		name: Option<&std::ffi::CStr>,
	) -> libc::pid_t {
		extern "C" fn sleeper(_: *mut libc::c_void) -> *mut libc::c_void {
			loop {
				// SAFETY: `pause` only waits for a signal.
				unsafe { libc::pause() };
			}
		}
		// SAFETY: see above.
		let child = unsafe { libc::fork() };
		assert!(child >= 0, "{}", std::io::Error::last_os_error());
		if child == 0 {
			// SAFETY: see above.
			unsafe {
				if libc::setpgid(0, group) != 0 {
					libc::_exit(3);
				}
				if let Some(name) = name
					&& libc::prctl(libc::PR_SET_NAME, name.as_ptr()) != 0
				{
					libc::_exit(6);
				}
				if !main_thread_exits {
					libc::_exit(0);
				}
				let mut thread: libc::pthread_t = 0;
				if libc::pthread_create(&raw mut thread, std::ptr::null(), sleeper, std::ptr::null_mut()) != 0 {
					libc::_exit(4);
				}
				libc::syscall(libc::SYS_exit, 0);
				libc::_exit(5);
			}
		}
		self.forked.push(child);
		child
	}

	/// Reaps the forked child `number` once it has ended, within `limit`,
	/// and returns its raw wait status; `None` when it is still running at
	/// the limit, after which it is killed and reaped.
	fn reap_within(&mut self, number: libc::pid_t, limit: std::time::Duration) -> Option<libc::c_int> {
		let deadline = std::time::Instant::now() + limit;
		let mut status: libc::c_int = 0;
		let ended = loop {
			// SAFETY: a non-blocking wait for this test's own child.
			if unsafe { libc::waitpid(number, &raw mut status, libc::WNOHANG) } == number {
				break Some(status);
			}
			if std::time::Instant::now() >= deadline {
				// SAFETY: this test's own child, unreaped, so the number is
				// its.
				unsafe {
					libc::kill(number, libc::SIGKILL);
					libc::waitpid(number, &raw mut status, 0);
				}
				break None;
			}
			std::thread::sleep(std::time::Duration::from_millis(10));
		};
		self.forked.retain(|forked| *forked != number);
		ended
	}
}

#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
impl Drop for Children {
	fn drop(&mut self) {
		let _ = self.utility.kill();
		let _ = self.utility.wait();
		for number in self.forked.drain(..) {
			// SAFETY: this test's own children, unreaped, so each number is
			// its own.
			unsafe {
				libc::kill(number, libc::SIGKILL);
				libc::waitpid(number, std::ptr::null_mut(), 0);
			}
		}
	}
}

/// The state letter in `/proc/<number>/stat` and the count in
/// `/proc/<number>/status`'s `Threads:`, `(b'?', 0)` where either cannot be
/// read.
#[cfg(target_os = "linux")]
fn state_and_threads(number: libc::pid_t) -> (u8, u32) {
	let state = fs::read(format!("/proc/{number}/stat"))
		.ok()
		.and_then(|stat| stat.iter().rposition(|byte| *byte == b')').and_then(|end| stat.get(end + 2).copied()))
		.unwrap_or(b'?');
	let threads = fs::read(format!("/proc/{number}/status"))
		.ok()
		.and_then(|status| {
			String::from_utf8_lossy(&status)
				.lines()
				.find_map(|line| line.strip_prefix("Threads:"))
				.and_then(|count| count.trim().parse().ok())
		})
		.unwrap_or(0);
	(state, threads)
}

/// Runs a query whose utility leaves a descendant that closes the pipe it
/// inherited and sleeps, records that descendant's process id (`$!`; `$$`
/// in a subshell is still the shell's), answers, and exits 0. Asserts the
/// answer, and returns the descendant's process id.
#[cfg(target_os = "linux")]
fn query_leaving_a_descendant(dir: &Path) -> i32 {
	let program = dir.join("locale");
	let marker = dir.join("descendant");
	let body = format!(
		"#!/bin/sh\n(exec 1>&-; exec sleep 30) &\necho $! > '{}'\nprintf 'ISO-8859-1\\n'\nexit 0\n",
		marker.display()
	);
	crate::testprog::write(&program, &body);
	let env = |_: &str| None;
	let answer = crate::locale::codeset_from_utility_for_test(&program, "C.UTF-8", &env);
	let descendant: i32 = fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
	if !matches!(&answer, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1") {
		// SAFETY: the test cleans up what it started before failing.
		unsafe { libc::kill(descendant, libc::SIGKILL) };
		panic!("{answer:?}");
	}
	descendant
}

/// Fails unless the process `descendant` is gone. The kill is delivered as
/// the group leader is reaped; this gives it the moment the scheduler
/// needs, then insists.
#[cfg(target_os = "linux")]
fn assert_ended(descendant: i32) {
	for _ in 0..200 {
		// SAFETY: a signal-free existence probe for a process this test
		// started and does not reap.
		if unsafe { libc::kill(descendant, 0) } != 0 {
			return;
		}
		std::thread::sleep(std::time::Duration::from_millis(10));
	}
	// SAFETY: as above; the test cleans up what it started before failing.
	unsafe { libc::kill(descendant, libc::SIGKILL) };
	panic!("the descendant {descendant} outlived the query");
}

/// Makes this thread, and every process and thread it starts from now on,
/// see a kernel before Linux 6.9 in the one way the locale query depends
/// on: `pidfd_send_signal` with `PIDFD_SIGNAL_PROCESS_GROUP` (4) fails with
/// `EINVAL`, as 6.8 answers any flag (`kernel/signal.c:3890-3892`). A
/// seccomp filter belongs to the thread that installs it and lasts until
/// that thread ends, so the rest of the test binary is untouched.
///
/// Before it returns it checks the filter took: a call with flag 4 and a
/// descriptor no process can have open answers `EINVAL`, where Linux 6.9
/// and later answer `EBADF`.
#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
fn as_linux_6_8() {
	use crate::seccomp::{answer, argument, equal, load};

	// `linux/audit.h`: this architecture's `AUDIT_ARCH_*`.
	const ARCH: u32 = if cfg!(target_arch = "x86_64") { 0xc000_003e } else { 0xc000_00b7 };
	let mut filter = [
		load(std::mem::offset_of!(libc::seccomp_data, arch)),
		equal(ARCH, 1, 0),
		answer(libc::SECCOMP_RET_ALLOW),
		load(std::mem::offset_of!(libc::seccomp_data, nr)),
		equal(u32::try_from(libc::SYS_pidfd_send_signal).unwrap(), 0, 3),
		load(argument(3)),
		equal(4, 0, 1),
		answer(libc::SECCOMP_RET_ERRNO | u32::try_from(libc::EINVAL).unwrap()),
		answer(libc::SECCOMP_RET_ALLOW),
	];
	crate::seccomp::install(&mut filter).unwrap_or_else(|err| panic!("{err}"));
	// SAFETY: signals nothing: the descriptor is not open.
	let sent = unsafe { libc::syscall(libc::SYS_pidfd_send_signal, libc::c_int::MAX, 0, 0usize, 4u32) };
	let err = std::io::Error::last_os_error();
	assert!(sent < 0 && err.raw_os_error() == Some(libc::EINVAL), "the filter did not take: {sent}, {err}");
}

/// A standard descriptor the caller has closed must not become the answer.
///
/// Whichever of them is closed, the open the child does for `/dev/null`
/// takes that number, so the answer stream has to be redirected first:
/// doing it the other way round put the answer file in `/dev/null`'s place
/// and left the later duplications reading *it* as their source. Measured
/// with stderr closed and real `/usr/bin/locale`: the diagnostics stream
/// carried `ISO-8859-1` instead of nothing and a loadable locale read as
/// unloadable.
#[cfg(target_os = "linux")]
#[test]
fn a_closed_standard_descriptor_never_becomes_the_answer() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	// A name only the utility can answer for, so the diagnostics stream is
	// exercised as well as the codeset one.
	let literal = "omp;literal";
	let mut copy = Command::new("cp");
	copy.arg("-a").arg(locales.join(SHELL_ONLY_LOCALE)).arg(locales.join(literal));
	assert!(copy.output().unwrap().status.success());
	let shell_path = locales.to_str().unwrap().to_owned();
	let env = move |key: &str| (key == "LOCPATH").then(|| shell_path.clone());
	// SAFETY: this test has a process of its own (`own_process`), and nothing else in
	// it reads `LOCPATH` concurrently.
	unsafe { std::env::set_var("LOCPATH", &locales) };
	for closed in 1..8u32 {
		let wanted: Vec<i32> = (0..3).filter(|standard| closed & (1 << standard) != 0).collect();
		// SAFETY: every descriptor is put back below, before anything else
		// in this process writes to one.
		let kept: Vec<(i32, i32)> =
			wanted.iter().map(|standard| (*standard, unsafe { libc::dup(*standard) })).collect();
		assert!(
			kept.iter().all(|&(_, saved)| saved >= 0),
			"dup of {wanted:?}: {}",
			std::io::Error::last_os_error()
		);
		for (standard, _) in &kept {
			// SAFETY: no owner in this process holds a standard descriptor. std
			// opens 0, 1 and 2 before `main` when they are closed, so no file
			// opened later has one of those numbers, and std's stdin, stdout and
			// stderr use them without owning them; this process runs only this
			// test (`own_process`). So closing one breaks no owner's I/O safety,
			// and `kept` holds an open duplicate of it (checked above), which the
			// loop below puts back.
			unsafe { libc::close(*standard) };
		}
		let codeset = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, None);
		let loadable = crate::locale::locale_loadable(literal, libc::LC_CTYPE_MASK);
		for (standard, saved) in &kept {
			// SAFETY: `saved` is the open duplicate `dup` made above, and only
			// `kept` has its number. The query has returned and keeps no
			// descriptor past its return (`locale.rs` starts no thread and holds
			// no descriptor in a static), so no owner holds the standard number:
			// `dup2` puts the duplicate back there and breaks no owner's I/O
			// safety, and `close` then releases the duplicate, which nothing else
			// uses.
			unsafe {
				libc::dup2(*saved, *standard);
				libc::close(*saved);
			}
		}
		assert!(
			matches!(&codeset, crate::locale::Codeset::Loaded(found) if found == "ISO-8859-1"),
			"closed {wanted:?}: {codeset:?}"
		);
		assert!(loadable, "closed {wanted:?}: the literal name is loadable");
	}
	// SAFETY: as above.
	unsafe { std::env::remove_var("LOCPATH") };
}

/// A query leaves the caller's signal mask as it found it, glibc's own
/// signals 32 and 33 included, and leaves an ignored disposition ignored.
///
/// Blocking every signal across the clone is this code's business and not
/// the caller's: a mask call whose failure went unchecked used to "restore"
/// an empty set and hand back a thread with nothing blocked, and a restore
/// through `pthread_sigmask` leaves 32 and 33 out of the set it puts on, so
/// a caller that had blocked them with the system call got them unblocked.
/// And resetting *ignored* dispositions is not `posix_spawn`'s contract —
/// with `SIGPIPE` ignored in the caller, a utility that raises it and then
/// answers succeeds under `posix_spawn` and died on signal 13 when this
/// reset it.
///
/// The mask checks need only a query that starts the utility, which a
/// search path holding no locale data starts as well, so they run where
/// `localedef` cannot build the locale; the answer is checked where it can.
#[cfg(target_os = "linux")]
#[test]
fn a_query_leaves_the_callers_signal_settings_alone() {
	use crate::host::{GLIBC_SIGNALS, raw_mask};

	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let built = shell_only_locale(dir.path()).is_some();
	let shell_path = dir.path().join("locales").to_str().unwrap().to_owned();
	let env = move |key: &str| (key == "LOCPATH").then(|| shell_path.clone());
	let blocked = |signal| {
		let mask = nix::sys::signal::SigSet::thread_get_mask();
		mask.is_ok_and(|held| held.contains(signal))
	};
	let mut usr1 = nix::sys::signal::SigSet::empty();
	usr1.add(nix::sys::signal::SIGUSR1);
	usr1.thread_block().unwrap();
	raw_mask(libc::SIG_BLOCK, GLIBC_SIGNALS);
	// SAFETY: this test has a process of its own (`own_process`); the disposition is
	// put back below.
	let kept = unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
	let before = blocked(nix::sys::signal::SIGUSR1);
	let glibc_before = raw_mask(libc::SIG_BLOCK, 0) & GLIBC_SIGNALS;
	let answer = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, None);
	let after = blocked(nix::sys::signal::SIGUSR1);
	let glibc_after = raw_mask(libc::SIG_BLOCK, 0) & GLIBC_SIGNALS;
	// A utility that raises the signal the caller ignores, then answers.
	let program = dir.path().join("locale");
	crate::testprog::write(&program, "#!/bin/sh\nkill -PIPE $$\nprintf 'UTF-8\\n'\n");
	let ignored = crate::locale::codeset_from_utility_for_test(&program, "C.UTF-8", &|_| None);
	let glibc_after_stand_in = raw_mask(libc::SIG_BLOCK, 0) & GLIBC_SIGNALS;
	// SAFETY: as above.
	unsafe { libc::signal(libc::SIGPIPE, kept) };
	raw_mask(libc::SIG_UNBLOCK, GLIBC_SIGNALS);
	usr1.thread_unblock().unwrap();
	if built {
		assert!(matches!(&answer, crate::locale::Codeset::Loaded(found) if found == "ISO-8859-1"), "{answer:?}");
	}
	assert!(before && after, "the caller's mask is its own: before {before}, after {after}");
	assert_eq!(glibc_before, GLIBC_SIGNALS, "the raw block took");
	assert_eq!(
		glibc_after, GLIBC_SIGNALS,
		"the caller's block on signals 32 and 33 is its own: {glibc_after:#x} of them after the query ({answer:?})"
	);
	assert!(
		matches!(&ignored, crate::locale::Codeset::Loaded(found) if found == "UTF-8"),
		"an ignored disposition stays ignored: {ignored:?}"
	);
	// The stand-in answered, so its query started a utility even on a host
	// with no `locale` utility of its own, where the first query starts none.
	assert_eq!(
		glibc_after_stand_in, GLIBC_SIGNALS,
		"the stand-in's query left {glibc_after_stand_in:#x} of signals 32 and 33 blocked"
	);
}

/// An inherited *handler* does not run in the child, in the one window
/// `execve` does not close by itself.
///
/// A successful `execve` resets every caught disposition on its own, so a
/// utility that raises a signal once it is running says nothing about
/// this code: the test that did that passed with the whole reset loop
/// deleted. The handler has to be observed — or observed not to run —
/// *before* the `execve`, and the child's life up to there is a few dozen
/// microseconds.
///
/// So this takes a process group of its own and sends `SIGUSR1` to it as
/// fast as it can while a query runs. The child is in that group until
/// its own `setpgid`, it starts with every signal blocked, and a signal
/// that arrives in that window is delivered the moment it puts the
/// caller's mask back — after the reset loop and before the `execve`.
///
/// The program named does not exist, so the only way the child can end
/// *on* the signal is by taking it before the `execve`; anything else
/// exits with the "would not run" status. That makes the test say when it
/// missed the window instead of passing because nothing happened. With
/// the reset loop deleted the inherited handler runs in the child
/// instead, writes the child's own number into the record below, and the
/// child goes on to the `execve` it cannot do — so both halves fail.
///
/// The storm carries a second signal, one the caller *ignores*. That is
/// the caller's own instruction and it has to reach the utility, so the
/// last query here runs a utility that asks a probe of its own whether
/// that number is ignored and unblocked, refuses unless it is, and only
/// then raises it at itself and answers. Surviving the signal is not proof
/// on its own — a blocked signal with the default disposition survives
/// too, and a mutant that reset the readable ignore and then blocked the
/// number passed the survival form twenty times out of twenty. The probe
/// (`the_ignored_signal_probe`) reads the disposition with `sigaction`
/// and the mask with `pthread_sigmask`, not from `/proc/<pid>/status`,
/// whose `SigIgn` and `SigBlk` lines a sandbox such as gVisor does not
/// write. What this cannot reach is an ignored disposition whose *read*
/// is denied, because denying one read needs a kernel filter, which lives
/// in this lane's harness rather than here.
#[cfg(target_os = "linux")]
#[test]
fn an_inherited_handler_does_not_run_in_the_child_before_exec() {
	use std::os::fd::AsRawFd as _;
	use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

	if !crate::own_process::own_process() {
		return;
	}
	/// This test's own number, and the descriptor the handler writes to.
	static OWNER: AtomicI32 = AtomicI32::new(0);
	static RECORD: AtomicI32 = AtomicI32::new(-1);

	extern "C" fn note_whoever_runs_this(_signal: libc::c_int) {
		// SAFETY: `getpid` and `write` are async-signal-safe, and the file
		// the descriptor names outlives every delivery below. A process
		// that is not this test is a child running an inherited handler.
		unsafe {
			let me = libc::getpid();
			if me != OWNER.load(Ordering::Relaxed) {
				let number = me.to_ne_bytes();
				libc::write(RECORD.load(Ordering::Relaxed), number.as_ptr().cast(), number.len());
			}
		}
	}

	let dir = tempfile::tempdir().unwrap();
	let record = dir.path().join("ran");
	let file = fs::File::create(&record).unwrap();
	// SAFETY: reading this process's own number.
	OWNER.store(unsafe { libc::getpid() }, Ordering::Relaxed);
	RECORD.store(file.as_raw_fd(), Ordering::Relaxed);
	// SAFETY: this test has a process of its own (`own_process`); the process
	// group is put back below, and both dispositions are left ignored there.
	// `SA_RESTART` keeps the storm from turning this process's own calls into
	// `EINTR`.
	let grouped = unsafe {
		let mut catching: libc::sigaction = std::mem::zeroed();
		catching.sa_sigaction = note_whoever_runs_this as extern "C" fn(libc::c_int) as libc::sighandler_t;
		catching.sa_flags = libc::SA_RESTART;
		libc::sigemptyset(&raw mut catching.sa_mask);
		assert_eq!(libc::sigaction(libc::SIGUSR1, &raw const catching, std::ptr::null_mut()), 0);
		// And one the caller *ignores*, which is its own instruction and
		// has to reach the utility: a child that put it back to default
		// would die on the storm's own delivery of it.
		assert_ne!(libc::signal(libc::SIGUSR2, libc::SIG_IGN), libc::SIG_ERR);
		let was = libc::getpgrp();
		// Its own group, so the storm reaches this test and its children
		// and nothing else the runner has going.
		assert_eq!(libc::setpgid(0, 0), 0, "a group of this test's own: {}", std::io::Error::last_os_error());
		was
	};
	let storming = std::sync::Arc::new(AtomicBool::new(true));
	let until = std::sync::Arc::clone(&storming);
	let storm = std::thread::spawn(move || {
		while until.load(Ordering::Relaxed) {
			// SAFETY: the group is this test's own, made above.
			unsafe {
				libc::kill(0, libc::SIGUSR2);
				libc::kill(0, libc::SIGUSR1);
			}
			// A gap, because a storm with none starves this process: every
			// delivery interrupts the query's own waiting, and the whole
			// test made no progress in 90 seconds. A fifth of a
			// millisecond still puts a signal inside a window the child
			// takes tens of microseconds to cross, and the round below
			// that sees it is the first.
			std::thread::sleep(std::time::Duration::from_micros(200));
		}
	});
	let program = dir.path().join("locale-no-such-program");
	let mut taken = None;
	let mut last = String::new();
	let mut died_ignoring = None;
	for _ in 0..64 {
		let answer = crate::locale::codeset_from_utility_for_test(&program, "C.UTF-8", &|_| None);
		let crate::locale::Codeset::Unasked(why) = &answer else {
			panic!("a program that is not there answered: {answer:?}");
		};
		last = why.clone();
		if why.contains(&format!("ended on signal {}", libc::SIGUSR2)) {
			died_ignoring = Some(why.clone());
			break;
		}
		if why.contains(&format!("ended on signal {}", libc::SIGUSR1)) {
			taken = Some(why.clone());
			break;
		}
	}
	storming.store(false, Ordering::Relaxed);
	storm.join().unwrap();
	// With the storm stopped, one query says outright whether the ignored
	// disposition reached a child. Surviving the signal is not enough to
	// say it: a *blocked* signal with the default disposition survives
	// too, and a mutant that reset the readable ignore and then blocked
	// the number passed that form twenty times out of twenty. So the
	// utility first runs this test binary's probe, which inherits the
	// utility's disposition and mask and answers by its exit status, and
	// refuses unless the number is ignored and unblocked; only then does it
	// raise the number at itself and answer. What this cannot reach is
	// still said where it is said above; restoring the *wrong* number, and
	// skipping the mask read-back, are covered by this lane's harness
	// probes rather than from here.
	let me = std::env::current_exe().unwrap();
	let quoted = format!("'{}'", me.display().to_string().replace('\'', "'\\''"));
	let raises = dir.path().join("locale-raises-the-ignored-signal");
	let script = format!(
		"#!/bin/sh\n\
		 {PROBE_ENV}=1 {quoted} --ignored --exact locale::tests::the_ignored_signal_probe >/dev/null 2>&1\n\
		 status=$?\n\
		 [ $status -eq {PROBE_OK} ] || {{ [ $status -eq 0 ] && exit {PROBE_NOT_RUN}; exit $status; }}\n\
		 kill -{signal} $$\n\
		 printf 'UTF-8\\n'\n",
		signal = libc::SIGUSR2
	);
	crate::testprog::write(&raises, &script);
	let ignoring = crate::locale::codeset_from_utility_for_test(&raises, "C.UTF-8", &|_| None);
	// Both numbers stay ignored from here, rather than going back to what
	// they were: a signal of the storm above can still be queued for the
	// process, waiting for a thread that can take it to run, and where what
	// they were is the default action — which is what this process inherits
	// unless its caller ignored the number — that signal would end this
	// process in the middle of the assertions below. Setting SIG_IGN discards
	// a pending one as well, and nothing later sees the disposition: this
	// process runs only this test.
	// SAFETY: the dispositions and the group are this process's own.
	unsafe {
		libc::signal(libc::SIGUSR1, libc::SIG_IGN);
		libc::signal(libc::SIGUSR2, libc::SIG_IGN);
		libc::setpgid(0, grouped);
	}
	let written = fs::read(&record).unwrap();
	let (numbers, partial) = written.as_chunks::<4>();
	let ran: Vec<i32> = numbers.iter().map(|number| i32::from_ne_bytes(*number)).collect();
	// Only the handler writes the record, so a part of a number is a run too.
	assert!(
		ran.is_empty() && partial.is_empty(),
		"the handler ran in the child before its `execve`: {ran:?}, and part of one: {partial:?}"
	);
	assert!(taken.is_some(), "no query took the signal before its `execve`, so nothing was proved: {last}");
	assert!(
		died_ignoring.is_none(),
		"a disposition the caller ignores was not left ignored: {died_ignoring:?}"
	);
	assert!(
		matches!(&ignoring, crate::locale::Codeset::Loaded(found) if found == "UTF-8"),
		"the signal the caller ignores reached the utility ignored and unblocked, and it survived \
		 raising it — status {PROBE_NOT_IGNORED} is a disposition that is no longer ignored, \
		 {PROBE_BLOCKED} is a blocked one, {PROBE_NOT_RUN} is a probe that did not run: {ignoring:?}"
	);
}

/// The environment variable that turns `the_ignored_signal_probe` on, and its exit statuses.
#[cfg(target_os = "linux")]
const PROBE_ENV: &str = "PI_LOCALE_IGNORED_SIGNAL_PROBE";
#[cfg(target_os = "linux")]
const PROBE_OK: i32 = 70;
#[cfg(target_os = "linux")]
const PROBE_NOT_IGNORED: i32 = 71;
#[cfg(target_os = "linux")]
const PROBE_BLOCKED: i32 = 72;
#[cfg(target_os = "linux")]
const PROBE_NOT_RUN: i32 = 73;

/// Not a test of its own: the probe that the stand-in utility of
/// `an_inherited_handler_does_not_run_in_the_child_before_exec` starts.
/// It runs in a process that inherited the utility's signal disposition
/// and mask, and says by its exit status whether `SIGUSR2` is ignored
/// ([`PROBE_NOT_IGNORED`] when not) and unblocked ([`PROBE_BLOCKED`] when
/// blocked), [`PROBE_OK`] when both hold. It reads them from the kernel, so
/// it answers in a sandbox whose `/proc/<pid>/status` has no `SigIgn` or
/// `SigBlk` line. A distinct success status keeps a probe that never ran
/// (a filter that matched no test exits 0) from reading as a pass.
#[cfg(target_os = "linux")]
#[test]
#[ignore = "started only by an_inherited_handler_does_not_run_in_the_child_before_exec's stand-in utility"]
fn the_ignored_signal_probe() {
	if std::env::var_os(PROBE_ENV).is_none() {
		return;
	}
	// SAFETY: reading this process's own disposition and mask, into
	// zeroed structures of the right types.
	let (disposition, blocked) = unsafe {
		let mut old: libc::sigaction = std::mem::zeroed();
		assert_eq!(libc::sigaction(libc::SIGUSR2, std::ptr::null(), &raw mut old), 0);
		let mut mask: libc::sigset_t = std::mem::zeroed();
		assert_eq!(libc::pthread_sigmask(libc::SIG_BLOCK, std::ptr::null(), &raw mut mask), 0);
		(old.sa_sigaction, libc::sigismember(&raw const mask, libc::SIGUSR2) == 1)
	};
	if disposition != libc::SIG_IGN {
		std::process::exit(PROBE_NOT_IGNORED);
	}
	if blocked {
		std::process::exit(PROBE_BLOCKED);
	}
	std::process::exit(PROBE_OK);
}

/// A name is the name of locale data, whatever punctuation it carries.
///
/// `newlocale` splits a name containing `;` per category and `setlocale`
/// takes it whole, so the one answer that is right is the reference's: data
/// literally so named loads (measured: `ISO-8859-1`, and rsync 3.5.1 prints
/// `ünï.txt`), and with no such data the C locale follows. This asserts
/// against `locale charmap` under the same environment, through both of
/// this code's paths — the shell's search path differing from this
/// process's, which spawns, and neither set, which does not.
#[cfg(target_os = "linux")]
#[test]
fn a_name_is_the_name_of_the_data_whatever_punctuation_it_carries() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let literal = ["astra=latin", "astra;latin", "LC_CTYPE=astra;LC_TIME=C"];
	for name in literal {
		let mut copy = Command::new("cp");
		copy.arg("-a").arg(locales.join(SHELL_ONLY_LOCALE)).arg(locales.join(name));
		assert!(copy.output().unwrap().status.success(), "{name}");
	}
	let absent = format!("LC_CTYPE={SHELL_ONLY_LOCALE};LC_TIME=C");
	let shell_path = locales.to_str().unwrap().to_owned();
	for name in literal.iter().copied().chain([absent.as_str()]) {
		let reference = Command::new("/usr/bin/locale")
			.arg("charmap")
			.env_clear()
			.env("LC_CTYPE", name)
			.env("LOCPATH", &locales)
			.output()
			.unwrap();
		let reference = String::from_utf8_lossy(&reference.stdout).trim().to_owned();
		// Spawning: the shell's search path is not this process's.
		let env = |key: &str| (key == "LOCPATH").then(|| shell_path.clone());
		let spawned = crate::locale::loaded_codeset(name, &env, None);
		assert!(
			matches!(&spawned, crate::locale::Codeset::Loaded(codeset) if *codeset == reference),
			"{name} spawned: {spawned:?} vs {reference}"
		);
		// In process: neither search path is set, so the same name has to
		// read the same way through `newlocale` or not be answered there.
		// SAFETY: this test has a process of its own (`own_process`), and nothing else
		// in it reads `LOCPATH` concurrently.
		unsafe { std::env::set_var("LOCPATH", &locales) };
		let here = crate::locale::loaded_codeset(name, &env, None);
		// SAFETY: as above.
		unsafe { std::env::remove_var("LOCPATH") };
		assert!(
			matches!(&here, crate::locale::Codeset::Loaded(codeset) if *codeset == reference),
			"{name} in process: {here:?} vs {reference}"
		);
	}
}

/// A long list of relative entries is passed to the child as the shell wrote
/// it, so nothing it is joined with can push it past what `execve` takes.
#[cfg(target_os = "linux")]
#[test]
fn two_thousand_relative_entries_still_resolve() {
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let cwd = dir.path().join("a-working-directory-with-a-name-of-its-own");
	fs::create_dir_all(&cwd).unwrap();
	std::os::unix::fs::symlink(locales.join(SHELL_ONLY_LOCALE), cwd.join(SHELL_ONLY_LOCALE)).unwrap();
	let (host, _) = crate::host::Host::for_test("rsync", "", &cwd);
	let child = host.child_env();
	let path = vec!["."; 2048].join(":");
	let env = |key: &str| (key == "LOCPATH").then(|| path.clone());
	let answer = crate::locale::loaded_codeset(SHELL_ONLY_LOCALE, &env, Some(&child));
	assert!(matches!(&answer, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1"), "{answer:?}");
}

/// The shell's conversion configuration decides whether a name's codeset is
/// an alias of the locale's own, and so whether libc loads it at all
/// (`findlocale.c`, `__gconv_compare_alias`). This asserts against the
/// reference under the same environment, so it holds whatever that glibc
/// makes of the alias.
#[cfg(target_os = "linux")]
#[test]
fn the_shells_conversion_configuration_reaches_the_lookup() {
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = shell_only_locale(dir.path()) else { return };
	let gconv = dir.path().join("gconv");
	fs::create_dir_all(&gconv).unwrap();
	fs::write(gconv.join("gconv-modules"), "alias OMP_RSYNC_ALIAS// ISO-8859-1//\n").unwrap();
	let aliased = format!("{SHELL_ONLY_LOCALE}.OMP_RSYNC_ALIAS");
	std::os::unix::fs::symlink(locales.join(SHELL_ONLY_LOCALE), locales.join(&aliased)).unwrap();
	let reference = Command::new("/usr/bin/locale")
		.arg("charmap")
		.env_clear()
		.env("LC_CTYPE", &aliased)
		.env("LOCPATH", &locales)
		.env("GCONV_PATH", &gconv)
		.output();
	let reference = match reference {
		Ok(reference) => reference,
		Err(err) => {
			eprintln!("skipped: /usr/bin/locale could not run: {err}");
			return;
		},
	};
	let reference = String::from_utf8_lossy(&reference.stdout).trim().to_owned();
	let locales = locales.to_str().unwrap().to_owned();
	let gconv = gconv.to_str().unwrap().to_owned();
	let env = |key: &str| match key {
		"LOCPATH" => Some(locales.clone()),
		"GCONV_PATH" => Some(gconv.clone()),
		_ => None,
	};
	let answer = crate::locale::loaded_codeset(&aliased, &env, None);
	assert!(matches!(&answer, crate::locale::Codeset::Loaded(codeset) if *codeset == reference), "{answer:?} vs {reference}");
}

/// A German and an English locale, both UTF-8 and complete, under
/// `<dir>/utility-locales`, built with `localedef`. `None` on a host without
/// locale sources (and a skip line for the calling test). Nothing here
/// depends on what the host has installed.
#[cfg(target_os = "linux")]
fn utility_locales(dir: &Path) -> Option<PathBuf> {
	let locales = dir.join("utility-locales");
	for (name, source) in [("de_XX.UTF-8", "de_DE"), ("en_XX.UTF-8", "en_US")] {
		fs::create_dir_all(locales.join(name)).unwrap();
		let built = Command::new("localedef").args(["-i", source, "-f", "UTF-8"]).arg(locales.join(name)).output();
		if !localedef_built(built, &format!("{source} UTF-8")) {
			return None;
		}
	}
	fs::write(dir.join("f1536"), vec![b'x'; 1536]).unwrap();
	fs::File::create(dir.join("f1234567")).unwrap().set_len(1_234_567).unwrap();
	Some(locales)
}

/// Clears whatever locale the test process passed to the shell, so each
/// script names its own.
#[cfg(target_os = "linux")]
const CLEAN_LOCALE: &str = "unset LC_ALL LANG LC_CTYPE LC_NUMERIC LC_TIME LC_COLLATE LC_MONETARY LC_MESSAGES \
                            LC_PAPER LC_NAME LC_ADDRESS LC_TELEPHONE LC_MEASUREMENT LC_IDENTIFICATION LOCPATH";

/// The last line of `df -B "'1" --output=size .`, a size well past a
/// thousand bytes: whether its digits are grouped, and by what.
#[cfg(target_os = "linux")]
fn df_grouping(line: &str) -> Option<char> {
	let size = line.trim();
	assert!(size.chars().next().is_some_and(|c| c.is_ascii_digit()), "{line:?}");
	size.chars().find(|c| !c.is_ascii_digit())
}

/// `df`, `du`, `env`, `fold` and `sort` find a locale only the shell
/// exports, through its `LOCPATH`, as the GNU utilities they stand in for
/// do as the shell's children. The builtin runs in this process, whose
/// environment has no `LOCPATH`, so asking libc here found nothing and every
/// one of them fell back to the C locale.
///
/// Measured against GNU coreutils 9.4 under the same exported environment:
/// `sort -sn` puts `1,10` before `1,9`, `du -h` prints `1,5K` and
/// `df -B "'1"` groups with dots. GNU `fold` and `env` 9.4 have neither
/// multibyte folding nor `QUOTING_STYLE`, so for those two the reference is
/// libc's: `locale charmap` reports UTF-8 for that locale under that
/// `LOCPATH`.
#[cfg(all(
	target_os = "linux",
	feature = "util.df",
	feature = "util.du",
	feature = "util.env",
	feature = "util.fold",
	feature = "util.sort"
))]
#[tokio::test]
async fn the_utilities_honour_a_locale_only_the_shell_exports() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = utility_locales(dir.path()) else { return };
	assert!(std::env::var_os("LOCPATH").is_none(), "the premise: this process has no LOCPATH");
	let script = format!(
		"{CLEAN_LOCALE}\nexport LOCPATH='{}'\n( export LC_ALL=de_XX.UTF-8\n  printf '1,9\\n1,10\\n' | sort -sn\n  du -h \
		 --apparent-size f1536\n  df -B \"'1\" --output=size . | tail -n 1 )\n( export LC_ALL=en_XX.UTF-8 \
		 QUOTING_STYLE=shell-escape X=é\n  printf 'é\\n' | fold -w1 | od -An -tx1\n  env | grep '^X=' )\n",
		locales.display()
	);
	let (code, out, err) = crate::host::run_script(&script, "", dir.path()).await;
	assert_eq!(code, 0, "{err}");
	let lines: Vec<&str> = out.lines().collect();
	assert_eq!(lines.len(), 6, "{out}");
	assert_eq!(&lines[..3], ["1,10", "1,9", "1,5K\tf1536"], "sort -sn and du -h take the German numerics");
	assert_eq!(df_grouping(lines[3]), Some('.'), "df groups digits the German way: {out}");
	assert_eq!(lines[4].trim(), "c3 a9 0a", "fold keeps the bytes of a UTF-8 character together");
	assert_eq!(lines[5], "X=é", "env prints a UTF-8 value as it is");
}

/// A locale environment in which one category names a locale that is not
/// installed leaves `df`, `du`, `env`, `fold` and `sort` in the C locale:
/// GNU utilities start with `setlocale(LC_ALL, "")`, which fails as a whole
/// then, and the other categories are not applied.
///
/// This process and the shell share `LOCPATH`, so the English locale loads
/// here too and only the missing `LC_TIME` decides. Measured against GNU
/// coreutils 9.4 under the same exported environment: `sort -sn` keeps
/// `1,000` before `2`, `sort` orders `A B a b`, `sort --debug` reports
/// `failed to set locale`, and `du` and `df` group no digits. For `fold`
/// and `env` the reference is libc's: the shell's own `setlocale` warns
/// that it cannot change `LC_TIME`.
#[cfg(all(
	target_os = "linux",
	feature = "util.df",
	feature = "util.du",
	feature = "util.env",
	feature = "util.fold",
	feature = "util.sort"
))]
#[tokio::test]
async fn a_missing_category_leaves_the_utilities_in_c() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let Some(locales) = utility_locales(dir.path()) else { return };
	// SAFETY: this test has a process of its own (`own_process`), and nothing else in
	// it reads `LOCPATH` concurrently.
	unsafe { std::env::set_var("LOCPATH", &locales) };
	let script = format!(
		"{CLEAN_LOCALE}\nexport LOCPATH='{}' LANG=en_XX.UTF-8 LC_TIME=zz_ZZ.UTF-8\nprintf '1,000\\n2\\n' | sort \
		 -sn\nprintf 'b\\nA\\na\\nB\\n' | sort\nprintf 'a\\n' | sort --debug 2>&1 | head -n 1\ndu --block-size=\"'1\" \
		 --apparent-size f1234567\ndf -B \"'1\" --output=size . | tail -n 1\nprintf 'é\\n' | fold -w1 | od -An \
		 -tx1\n( export QUOTING_STYLE=shell-escape X=é; env | grep '^X=' )\n",
		locales.display()
	);
	let (code, out, err) = crate::host::run_script(&script, "", dir.path()).await;
	// SAFETY: as above.
	unsafe { std::env::remove_var("LOCPATH") };
	assert_eq!(code, 0, "{err}");
	let lines: Vec<&str> = out.lines().collect();
	assert_eq!(lines.len(), 11, "{out}");
	assert_eq!(&lines[..2], ["1,000", "2"], "sort -sn takes C's numerics");
	assert_eq!(&lines[2..6], ["A", "B", "a", "b"], "sort compares bytes");
	assert_eq!(lines[6], "sort: failed to set locale", "sort --debug says why");
	assert_eq!(lines[7], "1234567\tf1234567", "du groups no digits");
	assert_eq!(df_grouping(lines[8]), None, "df groups no digits: {out}");
	assert_eq!(lines[9].trim(), "c3 0a a9 0a", "fold splits the bytes of a character");
	assert_eq!(lines[10], "X=''$'\\303\\251'", "env escapes a byte C cannot print");
}

/// Puts a seccomp filter on the calling thread, and on it alone, that
/// answers each of `calls` with `ENOSYS` and lets every other call through.
/// Docker's default profile answers `clone3` that way, so that a C library
/// falls back to `clone`. Once `no_new_privs` is set this needs no
/// privilege. A filter cannot be taken off again, so the thread keeps it:
/// the test's own process (`own_process`) under any runner.
///
/// With `probe_finds_clone3`, a `clone3` whose size is zero — the
/// capability probe's question — is answered `EINVAL`, as a kernel that has
/// the call answers it, and only a real `clone3` gets `ENOSYS`. That holds
/// under a profile that refuses every `clone3` as well: of two filters that
/// answer one call with an error, the newer one's error is returned
/// (`seccomp_run_filters` walks from the newest filter and takes an older
/// one's answer only when its action is stronger).
#[cfg(target_os = "linux")]
fn answer_enosys_on_this_thread(calls: &[libc::c_long], probe_finds_clone3: bool) {
	use crate::seccomp::{answer, argument, equal, load};

	let refuse =
		|errno: libc::c_int| answer(libc::SECCOMP_RET_ERRNO | u32::try_from(errno).unwrap());
	// Equal to `k`: on to the next instruction. Anything else: over `skip`.
	let unless = |k: u32, skip: u8| equal(k, 0, skip);
	// The call's number, and the low word of its second argument, which is
	// `clone3`'s size.
	let number = std::mem::offset_of!(libc::seccomp_data, nr);
	let size = argument(1);
	let clone3 = u32::try_from(libc::SYS_clone3).unwrap();
	let mut program = vec![load(number)];
	for call in calls {
		let call = u32::try_from(*call).unwrap();
		if probe_finds_clone3 && call == clone3 {
			// Each of the four after the first returns, so another call's
			// number skips all of them.
			program.extend([
				unless(call, 4),
				load(size),
				unless(0, 1),
				refuse(libc::EINVAL),
				refuse(libc::ENOSYS),
			]);
		} else {
			program.extend([unless(call, 1), refuse(libc::ENOSYS)]);
		}
	}
	program.push(answer(libc::SECCOMP_RET_ALLOW));
	crate::seccomp::install(&mut program).unwrap_or_else(|err| panic!("{err}"));
}

/// A stand-in for the locale utility that answers `ISO-8859-1`, so the
/// tests of how its child is made need no generated locale data and cannot
/// pass by finding none.
#[cfg(target_os = "linux")]
fn latin_utility(dir: &Path) -> PathBuf {
	let program = dir.join("latin-locale");
	crate::testprog::write(&program, "#!/bin/sh\nprintf 'ISO-8859-1\\n'\n");
	program
}

/// One query of the utility at `program`, from this thread.
#[cfg(target_os = "linux")]
fn ask(program: &Path) -> crate::locale::Codeset {
	crate::locale::codeset_from_utility_for_test(program, "C.UTF-8", &|_: &str| None)
}

/// Whether `answer` is the stand-in's.
#[cfg(target_os = "linux")]
fn is_latin(answer: &crate::locale::Codeset) -> bool {
	matches!(answer, crate::locale::Codeset::Loaded(codeset) if codeset == "ISO-8859-1")
}

/// Whether `answer` is a refusal to start the utility that names `why`.
#[cfg(target_os = "linux")]
fn not_started(answer: &crate::locale::Codeset, why: &str) -> bool {
	matches!(
		answer,
		crate::locale::Codeset::Unasked(said) if said.contains("could not be started") && said.contains(why)
	)
}

/// This process's open descriptors, as `/proc/self/fd` lists them.
#[cfg(target_os = "linux")]
fn open_descriptors() -> usize {
	fs::read_dir("/proc/self/fd").unwrap().count()
}

/// What this thread's `clone3` answers to the capability probe's question:
/// `EINVAL` where it has the call.
#[cfg(target_os = "linux")]
fn clone3_answer() -> Option<i32> {
	// SAFETY: a null argument block with a zero size is refused before the
	// kernel reads anything, so this makes no process.
	let made =
		unsafe { libc::syscall(libc::SYS_clone3, std::ptr::null::<super::CloneArgs>(), 0usize) };
	assert!(made < 0, "{made}");
	std::io::Error::last_os_error().raw_os_error()
}

/// Whether this thread's probe, which its first query ran, found `clone3`.
#[cfg(target_os = "linux")]
fn probe_found_clone3() -> bool {
	super::CHILD_CALLS.with(|calls| calls.clone3)
}

/// Where `clone3` answers `ENOSYS` from the start, as under Docker's default
/// seccomp profile, the probe finds no `clone3` and `clone` with
/// `CLONE_PIDFD` starts the utility; only a `clone` refused as well refuses
/// the query, and neither leaves a child or a descriptor behind. Where this
/// code does not make the raw `clone` call ([`super::CLONE_ARGUMENTS_KNOWN`])
/// the query is refused, as every such query was before `clone` was used.
///
/// Under that profile a query that could start its child through `clone3`
/// alone was refused for every locale, and 16 of the 24 `locale::` tests
/// failed. The probe is this thread's own and runs at its first query,
/// after the filter is on.
#[cfg(target_os = "linux")]
#[test]
fn a_clone3_that_answers_enosys_leaves_clone_to_start_the_utility() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let program = latin_utility(dir.path());
	let enosys = format!("os error {}", libc::ENOSYS);
	let descriptors = open_descriptors();
	answer_enosys_on_this_thread(&[libc::SYS_clone3], false);
	assert_eq!(clone3_answer(), Some(libc::ENOSYS));
	let cloned = ask(&program);
	assert!(!probe_found_clone3());
	if super::CLONE_ARGUMENTS_KNOWN {
		assert!(is_latin(&cloned), "{cloned:?}");
	} else {
		assert!(not_started(&cloned, "unsupported"), "{cloned:?}");
	}
	answer_enosys_on_this_thread(&[libc::SYS_clone], false);
	let refused = ask(&program);
	let why = if super::CLONE_ARGUMENTS_KNOWN {
		enosys.as_str()
	} else {
		"unsupported"
	};
	assert!(not_started(&refused, why), "{refused:?}");
	assert_eq!(open_descriptors(), descriptors);
	assert_no_task_has_children(|task| fs::read_to_string(task.join("children")));
}

/// A thread can gain a seccomp filter after its probe found `clone3`, and
/// `clone3` then answers `ENOSYS` at the call itself. That answer made no
/// process, and `clone` starts the utility in its place, leaving no child or
/// descriptor behind. The filter answers the probe's own question as a
/// kernel with `clone3` does and refuses only a real `clone3`, so the order
/// is the same on any machine: under Docker's default profile the probe
/// would otherwise find no `clone3`, and this path would never run.
#[cfg(target_os = "linux")]
#[test]
fn a_clone3_that_answers_enosys_at_the_call_leaves_clone_to_start_the_utility() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let program = latin_utility(dir.path());
	let descriptors = open_descriptors();
	answer_enosys_on_this_thread(&[libc::SYS_clone3], true);
	assert_eq!(clone3_answer(), Some(libc::EINVAL));
	let cloned = ask(&program);
	assert!(probe_found_clone3(), "the probe found no clone3, so the call-time path did not run");
	if super::CLONE_ARGUMENTS_KNOWN {
		assert!(is_latin(&cloned), "{cloned:?}");
	} else {
		assert!(not_started(&cloned, &format!("os error {}", libc::ENOSYS)), "{cloned:?}");
	}
	assert_eq!(open_descriptors(), descriptors);
	assert_no_task_has_children(|task| fs::read_to_string(task.join("children")));
}

/// A probe is the asking thread's own: another thread whose `clone3` is
/// refused does not send this one, whose `clone3` is not refused but whose
/// `clone` is, down `clone`. Under a profile that refuses every `clone3`,
/// this thread has neither call, and its query is refused.
#[cfg(target_os = "linux")]
#[test]
fn another_threads_refused_clone3_does_not_choose_this_threads_call() {
	if !crate::own_process::own_process() {
		return;
	}
	let dir = tempfile::tempdir().unwrap();
	let program = latin_utility(dir.path());
	let other = program.clone();
	std::thread::spawn(move || {
		answer_enosys_on_this_thread(&[libc::SYS_clone3], false);
		let _ = ask(&other);
		assert!(!probe_found_clone3());
	})
	.join()
	.unwrap();
	answer_enosys_on_this_thread(&[libc::SYS_clone], false);
	let own_clone3 = clone3_answer() == Some(libc::EINVAL);
	let answer = ask(&program);
	if own_clone3 {
		assert!(probe_found_clone3());
		assert!(is_latin(&answer), "{answer:?}");
	} else {
		assert!(not_started(&answer, &format!("os error {}", libc::ENOSYS)), "{answer:?}");
	}
	assert_no_task_has_children(|task| fs::read_to_string(task.join("children")));
}

/// Failure mode: the locale utility, a process a command starts, keeps the
/// host's OOM adjustment, so the kernel kills the host first when memory
/// runs out; or the child's write changes the host's value. The stand-in
/// answers its own value and its child's as the codeset.
#[cfg(target_os = "linux")]
#[test]
fn the_utility_and_its_child_get_the_tool_oom_score() {
	let score = "/proc/self/oom_score_adj";
	let Some(before) =
		crate::host::below_tool_score(module_path!(), "the_utility_and_its_child_get_the_tool_oom_score")
	else {
		return;
	};
	let dir = tempfile::tempdir().unwrap();
	let program = dir.path().join("score-locale");
	crate::testprog::write(
		&program,
		"#!/bin/sh\nread -r score < /proc/self/oom_score_adj\nprintf '%s-%s\\n' \"$score\" \"$(/bin/cat \
		 /proc/self/oom_score_adj)\"\n",
	);
	let answer = ask(&program);
	assert_eq!(fs::read_to_string(score).unwrap(), before);
	assert!(
		matches!(&answer, crate::locale::Codeset::Loaded(codeset) if codeset == "1000-1000"),
		"{answer:?}"
	);
}
