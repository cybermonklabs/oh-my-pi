//! Host and target-process heuristics for choosing an X11 input route.

use std::fs;

use pi_shell::proctree::Process;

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

/// Whether process `pid` runs a toolkit that silently drops `XSendEvent`
/// input, judged from its mapped libraries and Chromium's helper processes.
pub(super) fn process_drops_synthetic(pid: u32) -> bool {
	fs::read_to_string(format!("/proc/{pid}/maps")).is_ok_and(|maps| maps_drop_synthetic(&maps))
		|| chromium_embedder(pid)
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
/// ([`Process::children`]): where the kernel has no
/// `/proc/<pid>/task/<tid>/children` (built without `CONFIG_PROC_CHILDREN`,
/// as some Kata and microVM guests are), it finds them by their parent pid.
fn chromium_embedder(pid: u32) -> bool {
	if cmdline_is_chromium_helper(pid) {
		return true;
	}
	let Some(process) = i32::try_from(pid).ok().and_then(Process::from_pid) else {
		return false;
	};
	process
		.children()
		.iter()
		.filter_map(|child| u32::try_from(child.pid()).ok())
		.any(cmdline_is_chromium_helper)
}

fn cmdline_is_chromium_helper(pid: u32) -> bool {
	fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|raw| {
		raw.split(|&byte| byte == 0)
			.any(|arg| arg.starts_with(b"--type="))
	})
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
	/// not does not. Also where the kernel has no
	/// `/proc/<pid>/task/<tid>/children` (built without
	/// `CONFIG_PROC_CHILDREN`): there the child is found by its parent.
	#[test]
	fn a_chromium_helper_child_marks_its_parent_as_an_embedder() {
		use std::os::unix::process::CommandExt as _;

		use pi_builtins::proc_sys::{parent_pid, pids};

		for (script, helper) in [
			// `; :` keeps each shell from running its last command in its own
			// process: the outer shell is the parent of the inner one, whose
			// arguments are `sh -c 'sleep 60; :' <$0>`.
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
				let children: Vec<i32> = pids().filter(|&p| parent_pid(p) == Some(pid)).collect();
				pids().any(|p| parent_pid(p).is_some_and(|of| children.contains(&of)))
			};
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
			while !has_grandchild() {
				assert!(std::time::Instant::now() < deadline, "the inner shell never ran: {script}");
				std::thread::sleep(std::time::Duration::from_millis(5));
			}
			let embedder = chromium_embedder(parent.id());
			let itself = cmdline_is_chromium_helper(parent.id());
			// SAFETY: kill takes scalars; the group is the parent's own.
			unsafe { libc::kill(-pid, libc::SIGKILL) };
			let _ = parent.wait();
			assert!(!itself, "the parent itself read as a helper: {script}");
			assert_eq!(embedder, helper, "the parent of {script:?} read as an embedder: {embedder}");
		}
	}
}
