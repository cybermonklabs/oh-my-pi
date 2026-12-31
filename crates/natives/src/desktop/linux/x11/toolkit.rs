//! Host and target-process heuristics for choosing an X11 input route.

use std::{fs, ops::ControlFlow};

use omp_shell::proctree::Process;

/// `WM_CLASS` fragments of clients known to discard `XSendEvent` input.
/// xterm drops synthetic events unless `allowSendEvents` is set.
const SYNTHETIC_DROPPING_CLASSES: [&str; 8] =
	["gtk", "gdk", "qt", "chrome", "chromium", "firefox", "mozilla", "xterm"];

/// Mapped libraries of toolkits that discard synthetic (`send_event`) X11
/// input: GTK 3/4 read `XInput2` only, `LibreOffice` VCL and Qt 5/6 filter it,
/// Firefox (libxul) and CEF embed those toolkits.
const SYNTHETIC_DROPPING_LIBRARIES: [&str; 8] = [
	"libgtk-3.so",
	"libgtk-4.so",
	"libvcl",
	"libmergedlo",
	"libQt5Gui",
	"libQt6Gui",
	"libxul.so",
	"libcef.so",
];

pub(super) fn class_drops_synthetic(wm_class: &str) -> bool {
	let class = wm_class.to_ascii_lowercase();
	SYNTHETIC_DROPPING_CLASSES
		.iter()
		.any(|needle| class.contains(needle))
}

/// MPX core events also reach core-protocol window managers, which can
/// activate/raise the target. Keep them disabled, and reject legacy clients
/// rather than pretending XI2 input reaches them.
pub(super) fn requires_core_events(wm_class: &str, pid: Option<u32>) -> bool {
	let class = wm_class.to_ascii_lowercase();
	class
		.split('\0')
		.any(|part| matches!(part, "xterm" | "uxterm" | "rxvt" | "urxvt" | "xev" | "tk"))
		|| pid.is_some_and(|pid| {
			fs::read_to_string(format!("/proc/{pid}/maps")).is_ok_and(|maps| {
				maps.contains("/libtk8") || maps.contains("/libtk9") || maps.contains("/libXm.so")
			})
		})
}

/// Whether a client's toolkit drops `XSendEvent` input.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Drops {
	/// It does: input must not go by `XSendEvent`.
	Yes,
	/// It does not, as far as its process could be read whole.
	No,
	/// Its process could not be read whole (out of descriptors, say), so it
	/// may: names what could not be read.
	Unknown(String),
}

/// Whether process `pid` runs a toolkit that silently drops `XSendEvent`
/// input, judged from its mapped libraries and Chromium's helper processes;
/// [`Drops::Unknown`] when what could prove it does not drop it cannot be
/// read.
pub(super) fn process_drops_synthetic(pid: u32) -> Drops {
	let maps = match read_proc(pid, "maps") {
		Ok(Some(maps)) if maps_drop_synthetic(&String::from_utf8_lossy(&maps)) => return Drops::Yes,
		Ok(_) => None,
		Err(unread) => Some(unread),
	};
	match (chromium_embedder(pid), maps) {
		(Drops::Yes, _) => Drops::Yes,
		(Drops::No, None) => Drops::No,
		(Drops::No, Some(unread)) | (Drops::Unknown(unread), None) => Drops::Unknown(unread),
		(Drops::Unknown(more), Some(unread)) => Drops::Unknown(format!("{unread}; {more}")),
	}
}

/// `/proc/<pid>/<file>`: `Ok(None)` once no process has the pid (`ENOENT`,
/// `ESRCH`); `Err` naming a read that says nothing about the process (out of
/// descriptors, say).
fn read_proc(pid: u32, file: &str) -> Result<Option<Vec<u8>>, String> {
	let path = format!("/proc/{pid}/{file}");
	match fs::read(&path) {
		Ok(bytes) => Ok(Some(bytes)),
		Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => Ok(None),
		Err(error) => Err(format!("process {pid} ({path}: {error})")),
	}
}

fn maps_drop_synthetic(maps: &str) -> bool {
	SYNTHETIC_DROPPING_LIBRARIES
		.iter()
		.any(|library| maps.contains(library))
}

/// Whether process `pid` takes keyboard input only as core events, which the
/// XI2-MPX virtual keyboard never sends: Qt 5/6's xcb platform plugin reads
/// `XInput2` for the pointer only. Chromium's Qt theme shim loads that plugin
/// into a browser that reads its keys through `XInput2`.
pub(super) fn process_reads_core_keyboard(pid: u32) -> bool {
	fs::read_to_string(format!("/proc/{pid}/maps")).is_ok_and(|maps| maps_read_core_keyboard(&maps))
}

fn maps_read_core_keyboard(maps: &str) -> bool {
	(maps.contains("/libQt5XcbQpa.so") || maps.contains("/libQt6XcbQpa.so"))
		&& !maps.contains("/libqt5_shim.so")
		&& !maps.contains("/libqt6_shim.so")
}

/// Chromium and Electron statically link their toolkit, so maps alone miss
/// them; their fingerprint is `--type=<renderer|zygote|gpu-process>` helper
/// processes forked by the embedder (or the switch on a single-process
/// embedder itself). The children come from the process walk
/// ([`Process::visit_children`]): where the kernel has no
/// `/proc/<pid>/task/<tid>/children` (built without `CONFIG_PROC_CHILDREN`,
/// as some Kata and microVM guests are), it finds them by their parent pid.
/// Each child is read as the walk pins it and let go before the next, so
/// one child's descriptors are held at a time; a helper's command line,
/// read by pid, counts only once the pinned child is checked to run still,
/// so the pid named no other process. A child or a list of children that
/// cannot be read or checked (out of descriptors, say) leaves the answer
/// [`Drops::Unknown`], naming it, unless another child is a helper.
fn chromium_embedder(pid: u32) -> Drops {
	match chromium_helper(pid) {
		Ok(true) => return Drops::Yes,
		Ok(false) => {},
		Err(unread) => return Drops::Unknown(unread),
	}
	let process = match i32::try_from(pid).map(Process::try_from_pid) {
		Ok(Ok(Some(process))) => process,
		Ok(Ok(None)) | Err(_) => return Drops::No,
		Ok(Err(unread)) => return Drops::Unknown(unread.to_string()),
	};
	let mut unknown = Vec::new();
	let mut helper = false;
	let unread = process.visit_children(|child| {
		match u32::try_from(child.pid()).map_or(Ok(false), chromium_helper) {
			// The command line was read by pid: it is the child's only if the
			// child still runs, so its pid named no other process.
			Ok(true) => match child.still_running() {
				Ok(true) => {
					helper = true;
					return ControlFlow::Break(());
				},
				// Gone: a child that has gone is no helper.
				Ok(false) => {},
				Err(unread) => unknown.push(unread.to_string()),
			},
			Ok(false) => {},
			Err(unread) => unknown.push(unread),
		}
		ControlFlow::Continue(())
	});
	if helper {
		return Drops::Yes;
	}
	unknown.extend(unread.iter().map(ToString::to_string));
	if unknown.is_empty() {
		Drops::No
	} else {
		Drops::Unknown(unknown.join("; "))
	}
}

/// Whether process `pid` is a Chromium helper: an argument that starts with
/// `--type=`. A process that has gone is none.
fn chromium_helper(pid: u32) -> Result<bool, String> {
	Ok(read_proc(pid, "cmdline")?.is_some_and(|raw| {
		raw.split(|&byte| byte == 0)
			.any(|arg| arg.starts_with(b"--type="))
	}))
}

/// KDE Plasma 6 / Qt 6 clients on X11 can crash session-wide when a uinput
/// device is hot-plugged into Xorg, so the MPX route (which hot-plugs its
/// slaves) must not even be attempted there.
fn kde_x11_uinput_hotplug_is_unsafe(
	session_type: Option<&str>,
	desktops: [Option<&str>; 3],
	kde_full_session: Option<&str>,
	display: Option<&str>,
	wayland_display: Option<&str>,
) -> bool {
	let nonempty = |value: Option<&str>| value.is_some_and(|value| !value.trim().is_empty());
	let explicit_x11 = session_type.is_some_and(|value| value.eq_ignore_ascii_case("x11"));
	let explicit_wayland = session_type.is_some_and(|value| value.eq_ignore_ascii_case("wayland"));
	if explicit_wayland || (!explicit_x11 && nonempty(wayland_display)) {
		return false;
	}
	let kde_desktop = desktops.iter().flatten().any(|value| {
		value
			.split([':', ';', ','])
			.map(str::trim)
			.any(|token| token.eq_ignore_ascii_case("kde") || token.eq_ignore_ascii_case("plasma"))
	});
	let kde_full = kde_full_session.is_some_and(|value| {
		matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
	});
	(explicit_x11 || nonempty(display)) && (kde_desktop || kde_full)
}

pub(super) fn kde_x11_uinput_hotplug_is_unsafe_from_env() -> bool {
	let var = |name: &str| std::env::var(name).ok();
	let session_type = var("XDG_SESSION_TYPE");
	let current_desktop = var("XDG_CURRENT_DESKTOP");
	let session_desktop = var("XDG_SESSION_DESKTOP");
	let desktop_session = var("DESKTOP_SESSION");
	let kde_full_session = var("KDE_FULL_SESSION");
	let display = var("DISPLAY");
	let wayland_display = var("WAYLAND_DISPLAY");
	kde_x11_uinput_hotplug_is_unsafe(
		session_type.as_deref(),
		[current_desktop.as_deref(), session_desktop.as_deref(), desktop_session.as_deref()],
		kde_full_session.as_deref(),
		display.as_deref(),
		wayland_display.as_deref(),
	)
}

/// File name of the X server binary serving `DISPLAY`, read through the PID
/// in its `/tmp/.X{N}-lock` file. Servers without udev/libinput hotplug
/// (Xvfb, Xtigervnc/Xvnc) can never turn a uinput device into an X slave.
pub(super) fn x_server_exe_name() -> Option<String> {
	let display = std::env::var("DISPLAY").ok()?;
	let number = display.rsplit(':').next()?.split('.').next()?.trim();
	if number.is_empty() {
		return None;
	}
	let lock = fs::read_to_string(format!("/tmp/.X{number}-lock")).ok()?;
	let pid = lock.trim().parse::<u32>().ok()?;
	fs::read_link(format!("/proc/{pid}/exe"))
		.ok()
		.and_then(|exe| exe.file_name()?.to_str().map(str::to_owned))
		.or_else(|| {
			fs::read_to_string(format!("/proc/{pid}/comm"))
				.ok()
				.map(|comm| comm.trim().to_owned())
		})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn kde_x11_sessions_disable_uinput_hotplug() {
		let unsafe_for = |session, desktop, full, display, wayland| {
			kde_x11_uinput_hotplug_is_unsafe(session, [desktop, None, None], full, display, wayland)
		};
		assert!(unsafe_for(Some("x11"), Some("KDE"), None, None, None));
		assert!(unsafe_for(None, Some("ubuntu:plasma"), None, Some(":0"), None));
		assert!(unsafe_for(None, None, Some("true"), Some(":0"), None));
		// Explicit X11 wins over a stray WAYLAND_DISPLAY (nested compositor).
		assert!(unsafe_for(Some("x11"), Some("KDE"), None, Some(":0"), Some("wayland-0")));
		assert!(!unsafe_for(Some("wayland"), Some("KDE"), None, Some(":0"), None));
		assert!(!unsafe_for(None, Some("KDE"), None, Some(":0"), Some("wayland-0")));
		assert!(!unsafe_for(Some("x11"), Some("GNOME"), None, Some(":0"), None));
		assert!(!unsafe_for(None, Some("KDE"), None, None, None));
	}

	#[test]
	fn qt_xcb_clients_read_core_keyboard_events() {
		let maps =
			|library: &str| format!("7f2c1a000000-7f2c1a100000 r-xp 00000000 08:01 42 {library}\n");
		assert!(maps_read_core_keyboard(&maps("/usr/lib/x86_64-linux-gnu/libQt5XcbQpa.so.5.15.13")));
		assert!(maps_read_core_keyboard(&maps("/usr/lib/x86_64-linux-gnu/libQt6XcbQpa.so.6.4.2")));
		assert!(!maps_read_core_keyboard(&maps("/usr/lib/x86_64-linux-gnu/libgtk-3.so.0.2409.32")));
		let chrome_qt_theme = maps("/opt/google/chrome/libqt5_shim.so")
			+ &maps("/usr/lib/x86_64-linux-gnu/libQt5XcbQpa.so.5.15.13");
		assert!(!maps_read_core_keyboard(&chrome_qt_theme));
	}

	/// A process whose child is a Chromium helper (an argument that starts
	/// with `--type=`) reads as a Chromium embedder, and one whose child is
	/// not does not, in both arms: the kernel's
	/// `/proc/<pid>/task/<tid>/children` files as they are, and hidden
	/// (`ENOENT`, as on a kernel built without `CONFIG_PROC_CHILDREN`),
	/// where the walk finds the child by its parent.
	#[test]
	fn a_chromium_helper_child_marks_its_parent_as_an_embedder() {
		use std::os::unix::process::CommandExt as _;

		print_arm();
		for hide in [false, true] {
			for (script, helper) in [
				// `; :` keeps each shell from running its last command in its
				// own process: the outer shell is the parent of the inner one,
				// whose arguments are `sh -c 'sleep 60; :' <$0>`.
				("sh -c 'sleep 60; :' --type=renderer; :", true),
				("sh -c 'sleep 60; :' renderer; :", false),
			] {
				let mut parent = std::process::Command::new("sh")
					.args(["-c", script])
					.process_group(0)
					.spawn()
					.expect("spawn the parent");
				let pid = i32::try_from(parent.id()).expect("pid fits in i32");
				// The inner shell has started its sleep: the parent has a child
				// that has a child, read by parent pid alone.
				let has_grandchild = || {
					children_by_parent(pid)
						.iter()
						.any(|&child| !children_by_parent(child).is_empty())
				};
				let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
				while !has_grandchild() {
					assert!(std::time::Instant::now() < deadline, "the inner shell never ran: {script}");
					std::thread::sleep(std::time::Duration::from_millis(5));
				}
				let hidden = hide.then(|| omp_shell::proctree::hide_children_files(thread_ids(pid)));
				let embedder = chromium_embedder(parent.id());
				drop(hidden);
				let itself = chromium_helper(parent.id());
				// SAFETY: kill takes scalars; the group is the parent's own.
				unsafe { libc::kill(-pid, libc::SIGKILL) };
				let _ = parent.wait();
				let arm = if hide {
					"children files hidden"
				} else {
					"children files as they are"
				};
				assert_eq!(itself, Ok(false), "{arm}: the parent itself read as a helper: {script}");
				let expected = if helper { Drops::Yes } else { Drops::No };
				assert_eq!(embedder, expected, "{arm}: the parent of {script:?} read as {embedder:?}");
			}
		}
	}

	/// The processes whose recorded parent is `parent`, from a scan of
	/// `/proc`. Panics on a read that leaves a process unknown, so no wait
	/// on it passes for a child it could not see.
	fn children_by_parent(parent: i32) -> Vec<i32> {
		fs::read_dir("/proc")
			.expect("list /proc")
			.filter_map(|entry| {
				entry
					.expect("list /proc")
					.file_name()
					.to_str()?
					.parse()
					.ok()
			})
			.filter(|&pid| {
				omp_shell::sys::proc::read(pid)
					.unwrap_or_else(|error| panic!("read /proc/{pid}/stat: {error}"))
					.is_some_and(|now| now.ppid == parent)
			})
			.collect()
	}

	/// The thread ids `/proc/<pid>/task` lists.
	fn thread_ids(pid: i32) -> Vec<i32> {
		fs::read_dir(format!("/proc/{pid}/task"))
			.unwrap_or_else(|error| panic!("list the threads of {pid}: {error}"))
			.map(|entry| entry.unwrap_or_else(|error| panic!("list the threads of {pid}: {error}")))
			.filter_map(|entry| entry.file_name().to_str()?.parse().ok())
			.collect()
	}

	/// Set in the process [`in_own_process`] starts.
	const FD_PROBE: &str = "OMP_NATIVES_FD_PROBE";

	/// Runs the test `name` again in a process of its own ([`FD_PROBE`] set),
	/// with only stdin, stdout and stderr open, so it can lower or fill its
	/// descriptor table without starving the other tests, and fails with its
	/// output when that process fails or runs no test by that name. Of its
	/// output a passing run passes on only what follows an `UNKNOWN:` mark.
	/// True in that process.
	fn in_own_process(name: &str) -> bool {
		use std::os::unix::process::CommandExt as _;

		if std::env::var_os(FD_PROBE).is_some() {
			return true;
		}
		let mut command =
			std::process::Command::new(std::env::current_exe().expect("the test binary"));
		command
			.args(["--exact", name, "--nocapture", "--test-threads=1"])
			.env(FD_PROBE, "1");
		// SAFETY: close_range takes scalars, and runs in the child between fork
		// and exec; the descriptors it closes there are the parent's, which the
		// exec would otherwise keep where they lack close-on-exec.
		unsafe {
			command.pre_exec(|| {
				libc::syscall(libc::SYS_close_range, 3, libc::c_uint::MAX, 0);
				Ok(())
			});
		}
		let output = command
			.output()
			.expect("run the test in a process of its own");
		let text = format!(
			"{}{}",
			String::from_utf8_lossy(&output.stdout),
			String::from_utf8_lossy(&output.stderr)
		);
		assert!(output.status.success(), "{name} failed in a process of its own:\n{text}");
		assert!(
			text.contains("test result: ok. 1 passed"),
			"{name} ran no test in a process of its own:\n{text}"
		);
		// What it checked passes quietly; a line that says it checked nothing
		// is passed on, so the run reads the skip. libtest prints a test's
		// first line after its name, so the mark is looked for in the line.
		for line in text
			.lines()
			.filter_map(|line| line.find("UNKNOWN:").map(|at| &line[at..]))
		{
			println!("{line}");
		}
		false
	}

	/// The review's probe: 16 children of this process that are no helper,
	/// then a 17th, read with this process's descriptor limit at
	/// [`LIMIT_FDS`].
	const LIMIT_CHILDREN: usize = 17;
	const LIMIT_FDS: libc::rlim_t = 12;

	/// [`LIMIT_CHILDREN`] children of this process, each killed and reaped on
	/// drop: `sleep`s, then a shell that stops itself, whose `$0` is
	/// `--type=renderer` (a Chromium helper) or `renderer` (none).
	struct Fixture(Vec<std::process::Child>);

	impl Fixture {
		fn spawn(renderer: bool) -> Self {
			let mut children: Vec<std::process::Child> = (1..LIMIT_CHILDREN)
				.map(|_| {
					std::process::Command::new("sleep")
						.arg("60")
						.stdin(std::process::Stdio::null())
						.spawn()
						.expect("spawn sleep")
				})
				.collect();
			let name = if renderer {
				"--type=renderer"
			} else {
				"renderer"
			};
			children.push(
				std::process::Command::new("sh")
					.args(["-c", "kill -STOP $$", name])
					.stdin(std::process::Stdio::null())
					.spawn()
					.expect("spawn the renderer"),
			);
			Self(children)
		}

		/// The 17th child.
		fn last(&self) -> u32 {
			self.0.last().expect("the fixture's children").id()
		}
	}

	impl Drop for Fixture {
		fn drop(&mut self) {
			for child in &mut self.0 {
				let _ = child.kill();
				let _ = child.wait();
			}
		}
	}

	/// Sets this process's soft descriptor limit (`RLIMIT_NOFILE`) to `fds`
	/// and returns the one it replaced.
	fn set_descriptor_limit(fds: libc::rlim_t) -> libc::rlim_t {
		let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
		// SAFETY: getrlimit and setrlimit take a resource id and a pointer to
		// one live rlimit.
		unsafe {
			assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit), 0, "read RLIMIT_NOFILE");
			let before = limit.rlim_cur;
			limit.rlim_cur = fds;
			assert_eq!(libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit), 0, "set RLIMIT_NOFILE");
			before
		}
	}

	/// Says whether this kernel lists children in
	/// `/proc/<pid>/task/<tid>/children` or the walk reads them by their parent
	/// pid, so a run names its arm.
	fn print_arm() {
		let me = std::process::id();
		let files = fs::read_to_string(format!("/proc/{me}/task/{me}/children")).is_ok();
		println!(
			"arm: {}",
			if files {
				"children files as the kernel gives them"
			} else {
				"no children file: read by parent"
			}
		);
	}

	/// The review's probe: a renderer read after 16 children that are no
	/// helper, with this process's descriptor limit at 12, marks this process
	/// as an embedder, as it does at its own limit. The walk lets each child
	/// go before it reads the next.
	#[test]
	fn a_renderer_past_a_descriptor_limit_marks_its_parent_as_an_embedder() {
		if !in_own_process(
			"desktop::linux::x11::toolkit::tests::a_renderer_past_a_descriptor_limit_marks_its_parent_as_an_embedder",
		) {
			return;
		}
		print_arm();
		let fixture = Fixture::spawn(true);
		let before = set_descriptor_limit(LIMIT_FDS);
		let embedder = chromium_embedder(std::process::id());
		set_descriptor_limit(before);
		drop(fixture);
		assert_eq!(
			embedder,
			Drops::Yes,
			"the X11 classifier missed the renderer with limit {LIMIT_FDS} and {LIMIT_CHILDREN} live \
			 children"
		);
	}

	/// Controls of the descriptor-limit row: its fixture marks this process
	/// as an embedder at the process's own limit, and the same fixture with
	/// no helper reads as no embedder at the limit of 12, so the row's answer
	/// is the renderer, read, not a guess.
	#[test]
	fn the_descriptor_limit_fixture_reads_as_it_is() {
		if !in_own_process(
			"desktop::linux::x11::toolkit::tests::the_descriptor_limit_fixture_reads_as_it_is",
		) {
			return;
		}
		print_arm();
		let fixture = Fixture::spawn(true);
		let at_own_limit = chromium_embedder(std::process::id());
		drop(fixture);
		assert_eq!(
			at_own_limit,
			Drops::Yes,
			"the renderer was missed at the process's own descriptor limit"
		);
		let fixture = Fixture::spawn(false);
		let before = set_descriptor_limit(LIMIT_FDS);
		let without = chromium_embedder(std::process::id());
		set_descriptor_limit(before);
		drop(fixture);
		assert_eq!(
			without,
			Drops::No,
			"with no helper among {LIMIT_CHILDREN} children, the limit of {LIMIT_FDS} gave \
			 {without:?}"
		);
	}

	/// With every descriptor but two in use, this process can still be read,
	/// and its children listed, but no child can be pinned and checked: the
	/// answer is unknown, naming each child, the renderer too; never "no
	/// embedder". Each pin holds a pidfd there; a kernel without
	/// `pidfd_open` reads every child with two descriptors and says UNKNOWN.
	#[test]
	fn a_child_that_cannot_be_read_leaves_its_parent_unknown_by_name() {
		if !in_own_process(
			"desktop::linux::x11::toolkit::tests::a_child_that_cannot_be_read_leaves_its_parent_unknown_by_name",
		) {
			return;
		}
		print_arm();
		// SAFETY: pidfd_open takes scalars; the descriptor it returns is
		// closed at once.
		let probe = unsafe { libc::syscall(libc::SYS_pidfd_open, libc::getpid(), 0) };
		if probe < 0 {
			let error = std::io::Error::last_os_error();
			// No such call, or a syscall filter refuses it: the walk pins by
			// start time alone there.
			assert!(
				matches!(error.raw_os_error(), Some(libc::ENOSYS | libc::EPERM)),
				"probe pidfd_open: {error}"
			);
			println!(
				"UNKNOWN: pidfd_open is unavailable ({error}), so two free descriptors read every \
				 child"
			);
			return;
		}
		let fd = libc::c_int::try_from(probe).expect("a descriptor fits in c_int");
		// SAFETY: `fd` is the descriptor pidfd_open just returned.
		unsafe { libc::close(fd) };
		let fixture = Fixture::spawn(true);
		let renderer = fixture.last();
		let before = set_descriptor_limit(64);
		let mut held = Vec::new();
		loop {
			match fs::File::open("/dev/null") {
				Ok(file) => held.push(file),
				Err(error) if error.raw_os_error() == Some(libc::EMFILE) => break,
				Err(error) => panic!("open /dev/null: {error}"),
			}
		}
		held.truncate(held.len().saturating_sub(2));
		let embedder = chromium_embedder(std::process::id());
		drop(held);
		set_descriptor_limit(before);
		drop(fixture);
		match embedder {
			Drops::Unknown(unread) => assert!(
				unread.contains(&format!("process {renderer} (")),
				"the renderer {renderer} was not named among what could not be read: {unread}"
			),
			other => {
				panic!("a parent none of whose children could be read read as {other:?}, not unknown")
			},
		}
	}
}
