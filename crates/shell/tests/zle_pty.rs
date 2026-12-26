//! The interactive reader and the line editor of `obash` invoked as
//! `zsh -f -i`, against the real `/bin/zsh -f -i` on the same pty session
//! (same keys, same rc file): the final screens must match.
//!
//! Each case types its keys a line at a time, a `^C` in a write of its own,
//! waits until the line editor has handled them and waits for the next key
//! ([`Pty::zle_sync`]), and compares what the terminal shows.

#![cfg(unix)]

mod pty_support;
mod zsh_oracle;

use std::io::{self, Write as _};

use pty_support::{
	Pty, Spawn, TIMEOUT, ZLE_SYNC_SCRIPT, differential, have_real_zsh, wait_shell_blocked,
};

/// `zsh -f -i` with `PS1`/`RPS1` and the rc file `rc` (sourced with `.`
/// as the first command, since `-f` skips `.zshrc`), in its own home
/// directory: the prompt (`%~`) reads `~` wherever the tests run.
fn spawn(real: bool, rc: &str) -> Spawn {
	let s = if real {
		Spawn::real_zsh()
	} else {
		Spawn::zsh()
	};
	let home = s.home().to_owned();
	s.args(["-f", "-i"])
		.env("PS1", "%~ %# ")
		.env("RPS1", "[%?]")
		.rc_file(".zshrc", format!("{rc}\n. ~/{ZLE_SYNC_SCRIPT}\nprint -r -- RCDONE\n"))
		.zle_sync()
		.cwd(home)
		.size(24, 80)
}

/// Type `text` and wait until the line editor has handled it. The keys go
/// a line at a time ([`Pty::type_lines`]), and a `^C` goes in a write of
/// its own once the editor has handled the keys before it: the terminal
/// turns `^C` into `SIGINT` as it receives it and drops the keys still
/// waiting to be read. The `^C` goes once the shell blocks waiting for the
/// next key ([`wait_shell_blocked`], on Linux and macOS): a shell that has
/// just answered a sync is still returning from that handler, and a `^C`
/// sent then went unanswered (under gVisor the shell drew nothing after it
/// for the whole [`TIMEOUT`]). The editor never reads that key, so the wait
/// after it is first for the shell's answer to the interrupt (it leaves the
/// line and draws the next one), then for the editor.
fn keys(pty: &mut Pty, text: &str) -> io::Result<()> {
	for (i, part) in text.split('\x03').enumerate() {
		if i > 0 {
			wait_shell_blocked(pty.pid());
			pty.write("\x03")?;
			pty.read_some(TIMEOUT)?;
			pty.zle_sync(TIMEOUT)?;
		}
		if !part.is_empty() {
			pty.type_lines(part, TIMEOUT)?;
		}
	}
	Ok(())
}

/// Run `drive` against both shells after sourcing the rc file; the final
/// screens (`None` for zsh when it is not installed).
fn screens(
	rc: &str,
	drive: impl Fn(&mut Pty) -> io::Result<()>,
) -> io::Result<(String, Option<String>)> {
	let run = |pty: &mut Pty| -> io::Result<()> {
		pty.wait_raw(TIMEOUT)?;
		pty.write(". ~/.zshrc\r")?;
		pty.read_until("RCDONE", TIMEOUT)?;
		pty.zle_sync(TIMEOUT)?;
		// A clean screen for the case itself.
		keys(pty, "\x0c")?;
		drive(pty)
	};
	if !have_real_zsh() {
		let mut ours = spawn(false, rc).spawn()?;
		run(&mut ours)?;
		return Ok((ours.screen().contents(), None));
	}
	let (ours, real) = differential(spawn(false, rc), spawn(true, rc), run)?;
	Ok((ours, Some(real)))
}

/// Assert both screens are the same.
fn same(rc: &str, drive: impl Fn(&mut Pty) -> io::Result<()>) {
	let (ours, real) = match screens(rc, drive) {
		Ok(s) => s,
		Err(e) => panic!("pty session failed: {e}"),
	};
	if let Some(real) = real {
		assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
	}
}

#[test]
fn prompt_and_rprompt_render() {
	same("", |pty| keys(pty, "echo hi\r"));
}

#[test]
fn zsh_prompt_substitutions_resume_both_sides() {
	// A parked right prompt must not discard the left prompt's replay
	// results, rerun its command, or prevent the editor accepting a line.
	let rc = "setopt promptsubst\nPS1='$(print -rn -- LEFT)> '\nRPS1='<$(print -rn -- RIGHT)>'\n";
	same(rc, |pty| keys(pty, "echo accepted\r"));
}

#[test]
fn typing_editing_and_accept() {
	// ^B back a char, ^A start, ^E end, ^H delete backwards, ^D delete
	// under the cursor, ^K kill to the end, ^Y yank it back.
	same("", |pty| keys(pty, "echo helo\x02l\x01x\x04\x05 there\x08\x08\x08\x08\x08\x0b\x19!\r"));
}

#[test]
fn continuation_prompt_shows_open_constructs() {
	same("PS2='%_> '", |pty| keys(pty, "if true\rthen echo \"a\rb\"\rfi\r"));
}

#[test]
fn precmd_and_preexec_order_and_arguments() {
	let rc = "precmd() { print -r -- \"precmd $?\" }\npreexec() { print -r -- \"preexec <$1> <$2> \
	          <$3>\" }\nprecmd_functions=(p2)\np2() { print -r -- p2 }\n";
	same(rc, |pty| keys(pty, "false; echo a\r"));
}

#[test]
fn user_widget_edits_buffer_and_cursor() {
	let rc = "w() { BUFFER=\"X$BUFFER\"; CURSOR=1 }\nzle -N w\nbindkey '^T' w\n";
	same(rc, |pty| keys(pty, "echo abc\x14Y\r"));
}

#[test]
fn widget_listing_and_keymap_parameters() {
	let rc = "zle -N foo bar\nzle -N baz\n";
	same(rc, |pty| keys(pty, "zle -l; zle -lL; print ${widgets[foo]} ${+keymaps[emacs]}\r"));
}

#[test]
fn zle_fd_handler_fires() {
	// `/dev/null` is always readable: the handler runs as soon as the
	// editor waits for a key, once (it removes itself), so it has run when
	// the editor first answers [`Pty::zle_sync`] (handlers run in the order
	// they were added). The listing leaves out the harness's own handler.
	let rc = "exec {pfd}</dev/null\nh() { zle -I; print -r -- \"fired $# $(( $1 == pfd ))\"; zle \
	          -F $1; }\nzle -F $pfd h\n";
	same(rc, |pty| keys(pty, "zle -F | grep -v _zle_sync; echo after\r"));
}

/// The keys after `^C` wait for the next line editor: between the `INT`
/// and the next `zleread` both shells give the terminal its shell modes,
/// which echo, so a key typed then is echoed by the kernel and `PROMPT_SP`
/// marks the partial line (`e%` on macOS, under load).
#[test]
fn ctrl_c_abandons_the_line() {
	same("", |pty| {
		keys(pty, "echo abc\x03")?;
		keys(pty, "echo $?\r")
	});
}

#[test]
fn ctrl_c_abandons_a_continued_command() {
	same("PS2='%_> '", |pty| {
		keys(pty, "if true\recho x\x03")?;
		keys(pty, "echo $?\r")
	});
}

/// A widget whose autoloaded function has no definition file: zsh runs a
/// widget in a parameter scope of its own (`execzlefunc`'s
/// `startparamscope`), so even at the prompt its message names the shell
/// and the line being edited (`zsh:3:`), as a function's would, where a
/// command typed at the prompt reports neither.
#[test]
fn a_widget_whose_function_file_is_missing_names_the_line() {
	let rc =
		"mkdir -p ~/empty\nfpath=(~/empty)\nautoload -Uz nowhere\nzle -N w nowhere\nbindkey '^T' w\n";
	let (ours, real) = match screens(rc, |pty| {
		keys(pty, "print one\r")?;
		keys(pty, "echo x\x14")
	}) {
		Ok(s) => s,
		Err(e) => panic!("pty session failed: {e}"),
	};
	assert!(ours.contains("zsh:3: nowhere: function definition file not found"), "{ours}");
	if let Some(real) = real {
		assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
	}
}

/// The shell redraws the line at the new width before it handles the next
/// key, so the screen is read once the editor waits for one.
#[test]
fn resize_redraws() {
	same("", |pty| {
		keys(pty, "echo a long line of text")?;
		pty.resize(24, 40)?;
		pty.zle_sync(TIMEOUT)?;
		keys(pty, "\rprint $COLUMNS\r")
	});
}

/// A prompt two lines long at 80 columns wraps to three at 40: the
/// resized screen shows it once, as zsh redraws it.
#[test]
fn resize_redraws_a_prompt_wrapped_to_three_lines() {
	let prompt = format!("PS1='{} %# '", "p".repeat(86));
	same(&prompt, |pty| {
		keys(pty, "echo a long line of text")?;
		pty.resize(24, 40)?;
		pty.zle_sync(TIMEOUT)?;
		keys(pty, "\rprint $COLUMNS\r")
	});
}

/// A resize while shell code runs for the line editor (here a `zle -F`
/// handler) is redrawn once that code has returned, before the editor
/// reads anything else, as zsh does (it holds the signal while the handler
/// runs): the handler waits until the terminal has been resized and
/// `~/go` exists, then prints a marker; nothing is drawn while it runs,
/// and the line is redrawn after the marker.
#[test]
fn a_resize_while_a_handler_runs_is_redrawn_after_it() {
	const LOOPING: &str = "\x1b]9999;looping\x07";
	const DONE: &str = "\x1b]9999;done\x07";
	let rc = "mkfifo ~/gate\nexec {gate}<>~/gate\n_g() { local n; read -r -u $1 n; print -rn -- \
	          $'\\e]9999;looping\\a'; while [[ ! -e ~/go ]]; do :; done; print -rn -- \
	          $'\\e]9999;done\\a'; zle -F $1 }\nzle -F $gate _g\n";
	let spawns = [spawn(false, rc), spawn(true, rc)];
	let homes: Vec<std::path::PathBuf> = spawns.iter().map(|s| s.home().to_owned()).collect();
	// Per shell: what it wrote while the handler ran, and after it.
	let mut seen: Vec<(String, String)> = Vec::new();
	let mut run = |pty: &mut Pty| -> io::Result<()> {
		let home = &homes[seen.len()];
		pty.wait_raw(TIMEOUT)?;
		pty.write(". ~/.zshrc\r")?;
		pty.read_until("RCDONE", TIMEOUT)?;
		pty.zle_sync(TIMEOUT)?;
		keys(pty, "\x0c")?;
		keys(pty, "echo a long line of text")?;
		std::fs::OpenOptions::new()
			.write(true)
			.open(home.join("gate"))?
			.write_all(b"1\n")?;
		pty.read_until(LOOPING, TIMEOUT)?;
		pty.resize(24, 40)?;
		std::fs::write(home.join("go"), "")?;
		let during = pty.read_until(DONE, TIMEOUT)?;
		pty.zle_sync(TIMEOUT)?;
		let all = pty.output();
		let after = all[all.rfind(DONE).map_or(0, |at| at + DONE.len())..].to_owned();
		seen.push((during[..during.len() - DONE.len()].to_owned(), after));
		Ok(())
	};
	let [ours, real] = spawns;
	if have_real_zsh() {
		let (o, r) = differential(ours, real, &mut run).expect("pty session");
		assert_eq!(o, r, "obash screen:\n{o}\n--- zsh screen:\n{r}");
	} else {
		let mut ours = ours.spawn().expect("spawn obash");
		run(&mut ours).expect("pty session");
	}
	for (shell, (during, after)) in ["obash", "zsh"].iter().zip(&seen) {
		assert_eq!(during, "", "{shell} drew while the handler ran");
		assert!(after.contains("echo a long line of text"), "{shell} did not redraw: {after:?}");
	}
}

#[test]
fn vared_edits_a_parameter() {
	same("x=hello\n", |pty| {
		keys(pty, "vared x\r")?;
		keys(pty, " world\r")?;
		keys(pty, "print -r -- $x\r")
	});
}

/// `vared` in a `zpty` command edits on the pty, not on the shell's
/// terminal (zsh-autosuggestions' completion strategy fetches every
/// suggestion this way while the shell's own editor is active), and its
/// terminal mode changes do not wait for the shell to read the pty: the
/// shell sleeps meanwhile.
#[test]
fn vared_in_a_zpty_command_edits_on_the_pty() {
	let rc = "zmodload zsh/zpty\ncap() { zpty v 'vared -c x; print -r -- \"got:$x:end\"'; zpty -w \
	          v $'typed\\r'; sleep 0.5; zpty -r -m v out '*:end*'; print -r -- st=$? \
	          ${${out##*got:}%%:end*}; zpty -d v }\n";
	same(rc, |pty| keys(pty, "cap\r"));
}

/// A byte read past a key sequence (`^X` bound, `^Xe` not) is pushed back
/// and starts the next line (zsh's `kungetbuf` outlives the line). The `e`
/// goes with `^X`, so the editor reads it looking for a longer sequence;
/// the rest of the next line goes once the accepted line has run: on macOS
/// obash's screen showed keys still unread while the line ran echoed in
/// front of its output ([`Pty::type_lines`]).
#[test]
fn bytes_after_an_accepting_prefix_key_start_the_next_line() {
	same("bindkey '^X' accept-line\n", |pty| {
		keys(pty, "echo one\x18e")?;
		keys(pty, "cho two\r")
	});
}

/// `read -k` in a widget takes its key through the editor.
#[test]
fn read_k_in_a_widget_reads_a_key() {
	let rc = "w() { read -k 1 x; BUFFER+=\"<$x>\" }\nzle -N w\nbindkey '^T' w\n";
	same(rc, |pty| keys(pty, "echo ab\x14q\r"));
}

#[test]
fn print_z_stacks_the_next_line() {
	same("", |pty| keys(pty, "print -z echo stacked\r\r"));
}

#[test]
fn eof_on_an_empty_line_exits() {
	let s = Spawn::zsh()
		.args(["-f", "-i"])
		.env("PS1", "> ")
		.size(24, 80);
	let mut pty = match s.spawn() {
		Ok(p) => p,
		Err(e) => panic!("spawn failed: {e}"),
	};
	let r = pty
		.wait_raw(TIMEOUT)
		.and_then(|()| pty.write("\x04"))
		.and_then(|()| pty.wait(TIMEOUT));
	match r {
		Ok(status) => assert_eq!(status.code(), Some(0)),
		Err(e) => panic!("shell did not exit on ^D: {e}"),
	}
}

#[test]
fn ignoreeof_warns() {
	same("setopt ignoreeof\n", |pty| keys(pty, "\x04"));
}

/// Keys typed ahead of a line the shell still runs. The keys after the
/// accepting key go in the same write, so they wait unread while the
/// accepted line runs (a typist faster than the shell); zsh keeps them for
/// the next line, and the terminal, which took them in the editor's modes,
/// does not echo them.
fn type_ahead(pty: &mut Pty, text: &str) -> io::Result<()> {
	pty.write(text)?;
	pty.zle_sync(TIMEOUT)
}

#[test]
fn keys_typed_ahead_of_a_running_line() {
	same("", |pty| type_ahead(pty, "echo a long line of text\rprint $COLUMNS\r"));
	same("PS2='%_> '", |pty| type_ahead(pty, "if true\rthen echo \"a\rb\"\rfi\r"));
	same("", |pty| type_ahead(pty, "print -z echo stacked\r\r"));
	same("bindkey '^X' accept-line\n", |pty| type_ahead(pty, "echo one\x18echo two\r"));
}

/// The wait for the shell to read the keys typed ahead
/// ([`Pty::zle_sync`]) asks the terminal how many it still holds, and must
/// not ask while the kernel would retype them: a BSD kernel (macOS) sets
/// `PENDIN` when `ICANON` comes back on, which the shell does between the
/// lines of an unfinished command, and the next count of the input
/// (`FIONREAD` or a poll, both `ttnread`) first runs `ttypend`, which
/// feeds the waiting keys through the line discipline again and echoes
/// them. The instrument then prints what it measures: obash's screen in
/// `keys_typed_ahead_of_a_running_line` showed the lines still unread
/// ("b\"", "fi") before their prompts, 2 of 4 runs on macOS (platform
/// checks run 49794152051); the count comes while the terminal is
/// canonical in 63 of 63 calls of that test on Linux, whose kernel does
/// not retype.
#[test]
fn the_typed_ahead_wait_does_not_count_while_the_kernel_would_retype() {
	use std::{
		io::{Read as _, Write as _},
		os::fd::AsRawFd,
	};

	let (master, slave) = pty_support::open_pty(24, 80).expect("a pty");
	let mut master = std::fs::File::from(master);
	let tty = std::fs::File::from(slave);
	let modes = |tty: &std::fs::File| {
		let mut t = std::mem::MaybeUninit::<libc::termios>::zeroed();
		// SAFETY: tcgetattr writes one termios through the valid pointer.
		assert_eq!(unsafe { libc::tcgetattr(tty.as_raw_fd(), t.as_mut_ptr()) }, 0);
		// SAFETY: tcgetattr succeeded.
		unsafe { t.assume_init() }
	};
	let set = |tty: &std::fs::File, t: &libc::termios| {
		// SAFETY: a valid termios of this terminal.
		let rc = unsafe { libc::tcsetattr(tty.as_raw_fd(), libc::TCSANOW, std::ptr::from_ref(t)) };
		assert_eq!(rc, 0);
	};
	// The editor's modes: the keys typed next wait unread and unechoed.
	let mut t = modes(&tty);
	t.c_lflag &= !(libc::ICANON | libc::ECHO);
	set(&tty, &t);
	assert_eq!(pty_support::keys_unread(&tty).expect("the count"), Some(0), "no keys typed yet");
	master.write_all(b"fi\r").expect("type ahead");
	// The keys are in the terminal's input queue before the modes change:
	// input the kernel takes in after it would be echoed as it arrives.
	let landed = std::time::Instant::now();
	while pty_support::keys_unread(&tty).expect("the count") != Some(3) {
		assert!(landed.elapsed() < TIMEOUT, "the keys never reached the terminal");
		std::thread::sleep(std::time::Duration::from_millis(5));
	}
	// The shell's modes between the lines of an unfinished command; the
	// kernel sets `PENDIN` here (macOS; Linux keeps the bit and retypes
	// nothing), so the test sets it where the kernel does not.
	t.c_lflag |= libc::ICANON | libc::ECHO | libc::PENDIN;
	set(&tty, &t);
	assert_eq!(
		pty_support::keys_unread(&tty).expect("the count"),
		None,
		"the count was asked while the kernel would retype the input"
	);
	// SAFETY: a valid pollfd; the master is open for the call.
	let out = {
		let mut p = libc::pollfd { fd: master.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: one valid pollfd, a bounded wait.
		assert!(unsafe { libc::poll(&raw mut p, 1, 200) } >= 0);
		let mut buf = [0u8; 64];
		if p.revents & libc::POLLIN == 0 {
			Vec::new()
		} else {
			let n = master.read(&mut buf).unwrap_or(0);
			buf[..n].to_vec()
		}
	};
	assert!(out.is_empty(), "the terminal echoed the keys the count measured: {out:?}");
	// Back in the editor's modes the keys are still there, and counted.
	t.c_lflag &= !(libc::ICANON | libc::ECHO | libc::PENDIN);
	set(&tty, &t);
	assert_eq!(pty_support::keys_unread(&tty).expect("the count"), Some(3), "the keys typed ahead");
}

/// The shell, or another process, may turn canonical mode on between the
/// typed-ahead wait's reading of the modes and its count
/// ([`pty_support::keys_unread`], which holds no process still), and a BSD
/// kernel (macOS) then sets `PENDIN`: the wait reads the modes again before
/// it counts, and asks no count once they changed, as a count would retype
/// and echo the keys. `keys_unread_around` changes the modes there and
/// records whether the count was asked; the terminal must echo nothing. A
/// change during the count itself makes the count `None` too. Linux
/// retypes nothing, so the record of the count is what fails there.
///
/// Between the final reading of the modes and the count, only an error is
/// left: the count runs `ttypend` in the same call as its check of
/// `PENDIN` (XNU `tty.c`, xnu-12377.121.6: `TIOCSETA` sets `PENDIN` at
/// 1361; `FIONREAD` at 1150, `select` at 1666 and the kqueue filter at 3422
/// go through `ttnread`, which runs `ttypend` at 1730-1731). A count that
/// retyped the keys there is an error, not a `None`: canonical mode came on
/// across it and the kernel took `PENDIN` back (macOS). Linux keeps the bit
/// and retypes nothing: `None` there.
#[test]
fn the_typed_ahead_wait_asks_no_count_once_the_modes_changed() {
	use std::{
		cell::Cell,
		io::{Read as _, Write as _},
		os::fd::AsRawFd,
	};

	let (master, slave) = pty_support::open_pty(24, 80).expect("a pty");
	let mut master = std::fs::File::from(master);
	let tty = std::fs::File::from(slave);
	let modes = |tty: &std::fs::File| {
		let mut t = std::mem::MaybeUninit::<libc::termios>::zeroed();
		// SAFETY: tcgetattr writes one termios through the valid pointer.
		assert_eq!(unsafe { libc::tcgetattr(tty.as_raw_fd(), t.as_mut_ptr()) }, 0);
		// SAFETY: tcgetattr succeeded.
		unsafe { t.assume_init() }
	};
	let set = |tty: &std::fs::File, t: &libc::termios| {
		// SAFETY: a valid termios of this terminal.
		let rc = unsafe { libc::tcsetattr(tty.as_raw_fd(), libc::TCSANOW, std::ptr::from_ref(t)) };
		assert_eq!(rc, 0);
	};
	let mut t = modes(&tty);
	t.c_lflag &= !(libc::ICANON | libc::ECHO);
	set(&tty, &t);
	master.write_all(b"fi\r").expect("type ahead");
	let landed = std::time::Instant::now();
	while pty_support::keys_unread(&tty).expect("the count") != Some(3) {
		assert!(landed.elapsed() < TIMEOUT, "the keys never reached the terminal");
		std::thread::sleep(std::time::Duration::from_millis(5));
	}
	// The shell's modes between the lines of an unfinished command, with the
	// `PENDIN` a BSD kernel sets as `ICANON` comes back on.
	let mut canonical = t;
	canonical.c_lflag |= libc::ICANON | libc::ECHO | libc::PENDIN;
	let asked = Cell::new(false);
	let counting = |tty: &std::fs::File| {
		asked.set(true);
		pty_support::fionread(tty)
	};
	let got = pty_support::keys_unread_around(&tty, None, || set(&tty, &canonical), counting)
		.expect("the count");
	assert_eq!((got, asked.get()), (None, false), "the count was asked once the modes had changed");
	let echoed = {
		let mut p = libc::pollfd { fd: master.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: one valid pollfd, a bounded wait.
		assert!(unsafe { libc::poll(&raw mut p, 1, 200) } >= 0);
		let mut buf = [0u8; 64];
		if p.revents & libc::POLLIN == 0 {
			Vec::new()
		} else {
			let n = master.read(&mut buf).unwrap_or(0);
			buf[..n].to_vec()
		}
	};
	assert!(echoed.is_empty(), "the terminal echoed the keys typed ahead: {echoed:?}");
	// Modes changed while the count is taken: it is not used.
	set(&tty, &t);
	let changing = |tty: &std::fs::File| {
		let n = pty_support::fionread(tty);
		set(tty, &canonical);
		n
	};
	let got = pty_support::keys_unread_around(&tty, None, || {}, changing).expect("the count");
	assert_eq!(got, None, "a count across a change of the modes was used");
	// Canonical mode comes on in the last window, before the count: on macOS
	// the count retypes the keys and takes `PENDIN` back, an error.
	set(&tty, &t);
	let late = |tty: &std::fs::File| {
		set(tty, &canonical);
		pty_support::fionread(tty)
	};
	let got = pty_support::keys_unread_around(&tty, None, || {}, late);
	if cfg!(target_os = "macos") {
		let err = got.expect_err("a count that retyped the keys passed for a count");
		assert!(err.to_string().contains("retyped"), "{err}");
	} else {
		assert_eq!(got.expect("the count"), None, "Linux retypes nothing");
	}
	// The modes held still: the count is used.
	set(&tty, &t);
	assert_eq!(
		pty_support::keys_unread_around(&tty, None, || {}, pty_support::fionread).expect("the count"),
		Some(3)
	);
}

/// A count that holds the shell's process group still while it reads the
/// modes and counts ([`pty_support::keys_unread_around`] with the shell,
/// [`pty_support::HeldStill`]) retypes nothing: the shell cannot turn
/// canonical mode on across the count. The shell here is a child of the
/// test in a group of its own that turns canonical mode (with `ECHO`) on as
/// soon as it reads a byte from a pipe. The count sends it that byte right
/// before `FIONREAD` and gives it up to 200 ms to act: held still, it
/// cannot, and the count is the 3 keys typed; once the count is over, it
/// does (the test waits for that, so a shell that could never act fails
/// here too). A count that let it run would count across the change: `None`
/// on Linux, and on macOS, where the kernel sets `PENDIN` as `ICANON` comes
/// on and the count runs `ttypend`, a count that retyped and echoed the
/// keys, which `keys_unread_around` reports as an error. The terminal must
/// echo nothing. The waits of [`Pty`] hold nothing still
/// ([`the_typed_ahead_wait_stops_nothing`]).
#[test]
fn a_typed_ahead_count_that_holds_the_shell_still_retypes_nothing() {
	use std::{
		io::{Read as _, Write as _},
		os::fd::AsRawFd,
		time::{Duration, Instant},
	};

	/// A child of this test, killed and reaped when dropped.
	struct Child(libc::pid_t);
	impl Drop for Child {
		fn drop(&mut self) {
			// SAFETY: kill and waitpid take integer ids; our own child.
			unsafe {
				libc::kill(self.0, libc::SIGKILL);
				libc::waitpid(self.0, std::ptr::null_mut(), 0);
			}
		}
	}

	let (master, slave) = pty_support::open_pty(24, 80).expect("a pty");
	let mut master = std::fs::File::from(master);
	let tty = std::fs::File::from(slave);
	let lflag = |tty: &std::fs::File| {
		let mut t = std::mem::MaybeUninit::<libc::termios>::zeroed();
		// SAFETY: tcgetattr writes one termios through the valid pointer.
		assert_eq!(unsafe { libc::tcgetattr(tty.as_raw_fd(), t.as_mut_ptr()) }, 0);
		// SAFETY: tcgetattr succeeded.
		unsafe { t.assume_init() }
	};
	let mut editor = lflag(&tty);
	editor.c_lflag &= !(libc::ICANON | libc::ECHO);
	let mut canonical = editor;
	canonical.c_lflag |= libc::ICANON | libc::ECHO;
	let set = |t: &libc::termios| {
		// SAFETY: a valid termios of this terminal.
		let rc = unsafe { libc::tcsetattr(tty.as_raw_fd(), libc::TCSANOW, std::ptr::from_ref(t)) };
		assert_eq!(rc, 0);
	};
	set(&editor);
	master.write_all(b"fi\r").expect("type ahead");
	let landed = Instant::now();
	while pty_support::keys_unread(&tty).expect("the count") != Some(3) {
		assert!(landed.elapsed() < TIMEOUT, "the keys never reached the terminal");
		std::thread::sleep(Duration::from_millis(5));
	}
	let mut pipe = [0; 2];
	// SAFETY: room for the two descriptors.
	assert_eq!(unsafe { libc::pipe(pipe.as_mut_ptr()) }, 0);
	let (rx, tx) = (pipe[0], pipe[1]);
	let fd = tty.as_raw_fd();
	// SAFETY: the child calls only async-signal-safe functions (setpgid,
	// read, tcsetattr, _exit) on memory it was forked with.
	let pid = unsafe { libc::fork() };
	assert!(pid >= 0, "fork: {}", std::io::Error::last_os_error());
	if pid == 0 {
		// SAFETY: as above.
		unsafe {
			libc::setpgid(0, 0);
			let mut byte = 0u8;
			while libc::read(rx, (&raw mut byte).cast(), 1) == 1 {
				libc::tcsetattr(fd, libc::TCSANOW, &raw const canonical);
			}
			libc::_exit(0);
		}
	}
	let shell = Child(pid);
	// SAFETY: as in the child: its group is its own, whichever runs first;
	// the read end is the child's.
	unsafe {
		libc::setpgid(pid, pid);
		libc::close(rx);
	}
	let canonical_now = |tty: &std::fs::File| lflag(tty).c_lflag & libc::ICANON != 0;
	let count = |tty: &std::fs::File| {
		// SAFETY: one byte from valid memory to the pipe's write end.
		assert_eq!(unsafe { libc::write(tx, b"x".as_ptr().cast(), 1) }, 1);
		let asked = Instant::now();
		while !canonical_now(tty) && asked.elapsed() < Duration::from_millis(200) {
			std::thread::sleep(Duration::from_millis(1));
		}
		pty_support::fionread(tty)
	};
	let got = pty_support::keys_unread_around(&tty, Some(pid), || {}, count);
	// The shell acts once it runs again.
	let freed = Instant::now();
	while !canonical_now(&tty) {
		assert!(freed.elapsed() < TIMEOUT, "the shell never turned canonical mode on");
		std::thread::sleep(Duration::from_millis(5));
	}
	drop(shell);
	// SAFETY: the write end is ours.
	unsafe { libc::close(tx) };
	set(&editor);
	let echoed = {
		let mut p = libc::pollfd { fd: master.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: one valid pollfd, a bounded wait.
		assert!(unsafe { libc::poll(&raw mut p, 1, 200) } >= 0);
		let mut buf = [0u8; 64];
		if p.revents & libc::POLLIN == 0 {
			Vec::new()
		} else {
			let n = master.read(&mut buf).unwrap_or(0);
			buf[..n].to_vec()
		}
	};
	assert_eq!(
		(got.map_err(|e| e.to_string()), echoed),
		(Ok(Some(3)), Vec::new()),
		"the count the shell could change the modes across"
	);
	assert_eq!(pty_support::keys_unread(&tty).expect("the count"), Some(3));
}

/// `ps -o FIELD= -p PID` of process `pid`, trimmed; empty once it is gone
/// (Linux and macOS alike).
fn ps_field(pid: i32, field: &str) -> String {
	std::process::Command::new("ps")
		.args(["-o", &format!("{field}="), "-p", &pid.to_string()])
		.output()
		.map_or_default(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// The state letters of process `pid` (`ps_field`'s `stat`).
fn ps_state(pid: i32) -> String {
	ps_field(pid, "stat")
}

/// Wait until `pid`'s state (`ps_state`) starts with one of `letters`.
fn wait_state(pid: i32, letters: &[char]) {
	let since = std::time::Instant::now();
	while !ps_state(pid).starts_with(letters) {
		assert!(since.elapsed() < TIMEOUT, "{pid} never reached a state in {letters:?}");
		std::thread::sleep(std::time::Duration::from_millis(5));
	}
}

/// The wait for the keys typed ahead ([`Pty::wait_keys_taken`], and
/// [`Pty::zle_sync`] before its request) only reads the terminal: it stops
/// and continues no process. The shell's process group here holds a stopped
/// job, as one of a shell without job control is (`/bin/sh -c`: its jobs
/// run in its own group). A wait that stopped the group at each count
/// refused such a group (`process … of the shell's group … is stopped
/// already`, sami checks run 50051105887,
/// `zsh_computil_pty::compsys_ls_long_options`), and one that went on would
/// have continued the job with its `SIGCONT`.
///
/// The job stops itself before it runs a program (`kill -STOP $$`, then
/// `exec`): no process here is sent a stop while it may be in `execve`. XNU
/// acts on a `SIGSTOP` at once (`bsd/kern/kern_sig.c` 2373-2384 in
/// xnu-12377.121.6: it clears the pending bit and stops the task), and
/// `execve` gives the process a new task that keeps only the pending bits
/// (`bsd/kern/kern_exec.c` 5795, 5839-5840), so a stop that has acted on
/// the old task can be lost. With the shell's `kill -STOP $!` right after
/// `&`, the job never read as stopped in 1 of 5 macOS runs of each of the
/// two tests (platform checks run 50085913397).
#[test]
fn the_typed_ahead_wait_stops_nothing() {
	let spawn = Spawn::new("/bin/sh");
	let job_file = spawn.home().join("job");
	let mut pty = spawn
		.args([
			"-c",
			r#"/bin/sh -c 'kill -STOP $$; exec /bin/sleep 300' & echo $! >"$HOME/job"; echo READY; read x"#,
		])
		.spawn()
		.expect("spawn");
	pty.read_until("READY", TIMEOUT).expect("the job started");
	let job: i32 = std::fs::read_to_string(&job_file)
		.expect("the job's pid")
		.trim()
		.parse()
		.expect("a pid");
	/// The job, killed when the test ends however it ends.
	struct Job(i32);
	impl Drop for Job {
		fn drop(&mut self) {
			// SAFETY: kill takes integer ids; the test's own job.
			unsafe { libc::kill(self.0, libc::SIGKILL) };
		}
	}
	let _job = Job(job);
	wait_state(job, &['T']);
	let waited = pty.wait_keys_taken(TIMEOUT);
	let state = ps_state(job);
	assert!(
		waited.is_ok() && state.starts_with('T'),
		"the wait: {waited:?}; the job's state after it: {state:?}"
	);
}

/// The hold of the typed-ahead test ([`pty_support::HeldStill::stop`])
/// refuses a group with a process stopped already, as its `SIGCONT` would
/// continue it, and holds one with a zombie: a zombie runs no more and
/// takes no signal. The group's leader is a `/bin/sleep` that `/bin/sh`
/// became (`exec`) after it started its job, so nothing reaps the job. The
/// test sends no signal to a process that may be in `execve`, where XNU
/// loses a stop that has acted
/// ([`the_typed_ahead_wait_stops_nothing`]): it kills the zombie's job
/// once that job is `/bin/sleep` too, and the stopped job stops itself
/// before its `exec`.
#[test]
fn holding_a_group_still_refuses_only_a_process_stopped_already() {
	use std::os::unix::process::CommandExt as _;
	/// A group leader and its group, killed and reaped when dropped.
	struct Group(std::process::Child);
	impl Drop for Group {
		fn drop(&mut self) {
			let pid = i32::try_from(self.0.id()).expect("a pid");
			// SAFETY: kill takes integer ids; the test's own group.
			unsafe { libc::kill(-pid, libc::SIGKILL) };
			let _ = self.0.wait();
		}
	}
	let group = |script: &str| {
		let child = std::process::Command::new("/bin/sh")
			.args(["-c", script])
			.process_group(0)
			.spawn()
			.expect("spawn");
		Group(child)
	};
	// The leader and its one child, once the leader is `/bin/sleep`.
	let job_of = |g: &Group| {
		let leader = i32::try_from(g.0.id()).expect("a pid");
		let since = std::time::Instant::now();
		loop {
			let comm = ps_field(leader, "comm");
			if comm.ends_with("sleep")
				&& let [kid] = pty_support::children(leader)[..]
			{
				return (leader, kid);
			}
			assert!(since.elapsed() < TIMEOUT, "the leader never became /bin/sleep: {comm:?}");
			std::thread::sleep(std::time::Duration::from_millis(5));
		}
	};
	let zombie = group("/bin/sleep 300 & exec /bin/sleep 300");
	let (leader, kid) = job_of(&zombie);
	let since = std::time::Instant::now();
	while !ps_field(kid, "comm").ends_with("sleep") {
		assert!(since.elapsed() < TIMEOUT, "the job {kid} never became /bin/sleep");
		std::thread::sleep(std::time::Duration::from_millis(5));
	}
	// SAFETY: kill takes integer ids; the test's own process.
	assert_eq!(unsafe { libc::kill(kid, libc::SIGKILL) }, 0, "kill the job {kid}");
	wait_state(kid, &['Z']);
	let held = pty_support::HeldStill::stop(leader).map(|_| ());
	assert!(held.is_ok(), "a group with a zombie ({kid}): {held:?}");
	wait_state(leader, &['S']);
	let stopped = group("/bin/sh -c 'kill -STOP $$; exec /bin/sleep 300' & exec /bin/sleep 300");
	let (leader, kid) = job_of(&stopped);
	wait_state(kid, &['T']);
	let held = pty_support::HeldStill::stop(leader).map(|_| ());
	let err = held.expect_err("a group with a process stopped already was held");
	assert!(err.to_string().contains("stopped already"), "{err}");
	assert!(ps_state(kid).starts_with('T') && ps_state(leader).starts_with('S'));
}

/// The same keys a key at a time, 60 ms apart ([`Pty::type_keys`]): the
/// keys after the accepting key reach the terminal while the accepted line
/// may still run, in the shell's modes or in the next editor's.
fn type_as_a_typist(pty: &mut Pty, text: &str) -> io::Result<()> {
	pty.type_keys(text, std::time::Duration::from_millis(60))?;
	pty.zle_sync(TIMEOUT)
}

#[test]
fn keys_typed_one_at_a_time_across_a_running_line() {
	same("", |pty| type_as_a_typist(pty, "echo a long line of text\rprint $COLUMNS\r"));
	same("PS2='%_> '", |pty| type_as_a_typist(pty, "if true\rthen echo \"a\rb\"\rfi\r"));
	same("", |pty| type_as_a_typist(pty, "print -z echo stacked\r\r"));
	same("bindkey '^X' accept-line\n", |pty| type_as_a_typist(pty, "echo one\x18echo two\r"));
}

/// What reaches the shell between `^C` at the prompt and the next line
/// editor: how long the terminal keeps the modes that echo, and the keys
/// that come in the same write as the `^C`. Linux only: the terminal side's
/// modes are read through `/proc/PID/fd/0`.
#[cfg(target_os = "linux")]
mod ctrl_c_and_the_next_editor {
	use std::{
		fs, io,
		os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
		time::{Duration, Instant},
	};

	use omp_shell::{bash::TermFlag, sys::tty};

	use crate::pty_support::{Pty, Spawn, TIMEOUT, differential, have_real_zsh, wait_blocked};

	/// The pause between `^C` and the next key a typist leaves, 60 ms.
	const KEY: Duration = Duration::from_millis(60);

	/// `zsh -f -i` as the other cases of this file run it, with no rc of its
	/// own.
	fn spawn(real: bool) -> Spawn {
		super::spawn(real, "")
	}

	/// Source the rc file, clear the screen, and type `echo abc` (not
	/// accepted); return once the shell blocks waiting for the next key.
	fn start(pty: &mut Pty) -> io::Result<()> {
		pty.wait_raw(TIMEOUT)?;
		pty.write(". ~/.zshrc\r")?;
		pty.read_until("RCDONE", TIMEOUT)?;
		pty.zle_sync(TIMEOUT)?;
		pty.write("\x0c")?;
		pty.zle_sync(TIMEOUT)?;
		pty.write("echo abc")?;
		pty.zle_sync(TIMEOUT)?;
		wait_blocked(pty.pid());
		Ok(())
	}

	/// The terminal of shell `pid` (the pty's terminal side, whose modes are its
	/// own on Linux, not the other side's), opened anew to read its modes.
	fn terminal_of(pid: i32) -> io::Result<fs::File> {
		let path = fs::read_link(format!("/proc/{pid}/fd/0"))?;
		fs::OpenOptions::new()
			.read(true)
			.custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
			.open(path)
	}

	/// The prompt this file's `PS1` (`%~ %# `) drew, from the first line of
	/// `screen`: its first two words when they are a directory (`%~`: one
	/// that starts with `~` or `/`) and a prompt mark, `~ %`, or `~ #` where
	/// the shell is privileged; `None` when that line holds no such prompt.
	/// Read from the shell's own drawing, never guessed: zsh's `%#` is `#`
	/// for a shell whose effective user is root and for one with a POSIX.1e
	/// capability raised, obash's for an effective user of root only
	/// (`src/bash/vm/builtins/zsh_prompt.rs`), and `%` for every other
	/// shell. Counting it tells the prompt drawn after `^C` from the one
	/// before it, whoever runs the tests.
	fn prompt_mark(screen: &str) -> Option<String> {
		let mut words = screen.lines().next()?.split_whitespace();
		let (dir, mark) = (words.next()?, words.next()?);
		let is_dir = dir.starts_with('~') || dir.starts_with('/');
		(is_dir && matches!(mark, "%" | "#")).then(|| format!("{dir} {mark}"))
	}

	/// [`prompt_mark`] reads the mark the shell drew, for the root prompt
	/// as for every other, and finds none on a first line that holds no
	/// prompt: a blank or padded line would match the screen's padding, and
	/// other words before a mark are no prompt.
	#[test]
	fn the_prompt_mark_is_the_one_the_shell_drew() {
		let line = |mark: &str| format!("~ {mark} echo abc{}[0]\n~ {mark}", " ".repeat(60));
		assert_eq!(prompt_mark(&line("%")).as_deref(), Some("~ %"));
		assert_eq!(prompt_mark(&line("#")).as_deref(), Some("~ #"));
		assert_eq!(prompt_mark("/tmp/x # echo").as_deref(), Some("/tmp/x #"));
		let padded = " ".repeat(80);
		for screen in ["", "\n~ %", padded.as_str(), "~", "RCDONE", "RCDONE #", "~ echo abc"] {
			assert_eq!(prompt_mark(screen), None, "{screen:?}");
		}
	}

	/// After `^C` at the prompt each shell gives the terminal its own modes,
	/// which echo, until its next line editor takes it back. That window may be
	/// at most a typist's pause ([`KEY`]) longer in obash than in zsh: a key
	/// typed in the window is echoed by the kernel, so a typist who types on
	/// [`KEY`] after `^C` sees it echoed by obash and not by zsh. Measured from
	/// the `^C` until the terminal has echo off again after it was seen on, or
	/// until the next prompt ([`prompt_mark`], the one the shell drew) is on
	/// the screen with echo off (a window shorter than one look). Each shell
	/// runs [`TRIALS`] sessions and its shortest window counts: a loaded
	/// machine lengthens some windows by chance, a shell that holds the
	/// terminal lengthens every one. Every window is in the messages of the
	/// assertions below; a passing run prints nothing, as the Bazel
	/// `rust_test` row fails a passing test whose output no list names
	/// (`.github/sami/rust-test.sh`).
	#[test]
	fn ctrl_c_gives_the_terminal_back_to_the_editor_within_zshs_time() {
		/// Sessions per shell.
		const TRIALS: usize = 3;
		assert!(have_real_zsh(), "no real zsh to compare with");
		let mut windows: Vec<Duration> = Vec::new();
		let mut run = |pty: &mut Pty| -> io::Result<()> {
			start(pty)?;
			// The prompt the shell drew for the line `^C` abandons; the next
			// one drawn is the second on the screen.
			let screen = pty.screen().contents();
			let prompt = prompt_mark(&screen).ok_or_else(|| {
				io::Error::other(format!(
					"no `<dir> <%|#>` prompt on the first line of the screen:\n{screen}"
				))
			})?;
			let term = terminal_of(pty.pid())?;
			let t0 = Instant::now();
			pty.write("\x03")?;
			let mut seen_echo = false;
			loop {
				let echo = tty::attrs(term.as_raw_fd())?.get(TermFlag::Echo);
				seen_echo |= echo;
				if !echo && (seen_echo || pty.screen().contents().matches(&prompt).count() >= 2) {
					break;
				}
				if t0.elapsed() > TIMEOUT {
					return Err(io::Error::new(
						io::ErrorKind::TimedOut,
						format!(
							"the editor did not take the terminal back; the prompt {prompt:?} and the \
							 screen:\n{}",
							pty.screen().contents()
						),
					));
				}
				std::thread::sleep(Duration::from_micros(200));
			}
			windows.push(t0.elapsed());
			pty.read_some(TIMEOUT)?;
			pty.zle_sync(TIMEOUT)?;
			pty.write("echo $?\r")?;
			pty.zle_sync(TIMEOUT)
		};
		for _ in 0..TRIALS {
			let (ours, real) = match differential(spawn(false), spawn(true), &mut run) {
				Ok(s) => s,
				Err(e) => panic!("pty session failed: {e}"),
			};
			assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
		}
		assert_eq!(windows.len(), 2 * TRIALS, "one window per session: {windows:?}");
		// `differential` runs obash first, then zsh.
		let shortest = |shell: usize| windows.iter().skip(shell).step_by(2).min().copied();
		let (ours_w, zsh_w) = (shortest(0).unwrap(), shortest(1).unwrap());
		assert!(
			ours_w <= zsh_w + KEY,
			"obash gave the terminal back to its editor {ours_w:?} after ^C at the soonest, zsh \
			 {zsh_w:?}; every window: {windows:?}"
		);
	}

	/// Keys that come in the same write as `^C`, after it, are kept for the
	/// next line editor: the terminal drops only the input before the `^C`
	/// (`ISIG` without `NOFLSH`), and they arrive while the editor's modes (no
	/// echo) are in effect. The first key is `^@` (set-mark-command), which
	/// changes no text: zsh 5.9 reads one key after an INT into the line it
	/// abandons, obash none, and either way `echo $?` starts the next line.
	#[test]
	fn keys_after_ctrl_c_in_its_write_start_the_next_line() {
		assert!(have_real_zsh(), "no real zsh to compare with");
		let run = |pty: &mut Pty| -> io::Result<()> {
			start(pty)?;
			pty.write("\x03\x00echo $?\r")?;
			pty.read_some(TIMEOUT)?;
			pty.zle_sync(TIMEOUT)
		};
		let (ours, real) = match differential(spawn(false), spawn(true), run) {
			Ok(s) => s,
			Err(e) => panic!("pty session failed: {e}"),
		};
		assert!(ours.contains("\n130\n"), "obash did not run the keys typed with ^C:\n{ours}");
		assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
	}
}

/// The mark `PROMPT_SP` writes after output left without its newline, with
/// `PROMPT_EOL_MARK` unset (its default, `%B%S%#%s%b`): the text and the SGR
/// sequences from the command's output to the end of the mark, compared with
/// the real zsh.
#[test]
fn prompt_sp_default_mark_and_attributes() {
	fn mark(out: &str) -> String {
		let from = out.find("\nx").map_or(out.len(), |i| i + 1);
		let rest = &out[from..];
		let rest = &rest[..rest.find('\r').unwrap_or(rest.len())];
		let mut s = String::new();
		let mut it = rest.chars().peekable();
		while let Some(c) = it.next() {
			if c == '\x1b' {
				if it.peek() == Some(&'[') {
					it.next();
					let mut p = String::new();
					for d in it.by_ref() {
						if ('\x40'..='\x7e').contains(&d) {
							if d == 'm' {
								s.push('{');
								s.push_str(&p);
								s.push('}');
							}
							break;
						}
						p.push(d);
					}
				} else {
					it.next();
				}
			} else if !c.is_control() && c != ' ' {
				s.push(c);
			}
		}
		s
	}
	if !have_real_zsh() {
		return;
	}
	let run = |real: bool| -> io::Result<String> {
		let mut pty = spawn(real, "unset PROMPT_EOL_MARK").spawn()?;
		pty.wait_raw(TIMEOUT)?;
		pty.write(". ~/.zshrc\r")?;
		pty.read_until("RCDONE", TIMEOUT)?;
		pty.zle_sync(TIMEOUT)?;
		keys(&mut pty, "\x0c")?;
		let start = pty.output().len();
		keys(&mut pty, "print -n x\r")?;
		let out = pty.output();
		Ok(mark(out.get(start..).unwrap_or(&out)))
	};
	let ours = run(false).expect("obash session");
	let real = run(true).expect("zsh session");
	assert!(real.starts_with('x') && real.len() > 2, "zsh drew no mark after x: {real:?}");
	assert_eq!(ours, real, "the PROMPT_SP mark differs from zsh's");
}
