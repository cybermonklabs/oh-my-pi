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

/// [`interactive`] of obash as `zsh`, or of the real zsh.
fn spawn(real: bool, rc: &str) -> Spawn {
	let s = if real {
		Spawn::real_zsh()
	} else {
		Spawn::zsh()
	};
	interactive(s, rc)
}

/// `s` as `zsh -f -i` with `PS1`/`RPS1` and the rc file `rc` (sourced with
/// `.` as the first command, since `-f` skips `.zshrc`), in its own home
/// directory: the prompt (`%~`) reads `~` wherever the tests run.
fn interactive(s: Spawn, rc: &str) -> Spawn {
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

/// A resize while the line editor waits for a key: zsh's `SIGWINCH`
/// handler sets `COLUMNS` before the `WINCH` trap runs (a read-only one
/// too, as it writes its C variable), and the editor does not set it again
/// after the trap (a width the trap assigned stays). Expected from zsh 5.9
/// under `zpty` on a 30 × 100 terminal resized to 120 columns from another
/// process, the same in 3 runs; the width before the resize never shows.
#[test]
fn a_resize_at_the_prompt_sets_columns_before_the_trap() {
	for (rc, after) in [
		("readonly COLUMNS\ntrap 'print -r -- TRAP_$COLUMNS' WINCH", "AFTER_120"),
		("trap 'print -r -- TRAP_$COLUMNS; COLUMNS=75' WINCH", "AFTER_75"),
	] {
		let (ours, real) = match screens(rc, |pty| {
			pty.resize(24, 120)?;
			pty.zle_sync(TIMEOUT)?;
			keys(pty, "print -r -- AFTER_$COLUMNS\r")
		}) {
			Ok(s) => s,
			Err(e) => panic!("pty session failed: {e}"),
		};
		assert!(ours.contains("TRAP_120") && ours.contains(after), "{rc}:\n{ours}");
		assert!(!ours.contains("TRAP_80") && !ours.contains("AFTER_80"), "{rc}:\n{ours}");
		if let Some(real) = real {
			assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
		}
	}
}

/// The `WINCH` trap's marker, and an rc file with a short prompt, no right
/// prompt and a `WINCH` trap that writes the marker alone.
const TRAP: &str = "\x1b]9999;trap\x07";
const TRAP_RC: &str = "PS1='PQ> '\nRPS1=\nTRAPWINCH() { print -rn -- $'\\e]9999;trap\\a' }\n";

/// What each shell writes after `signal` and before its `WINCH` trap's
/// output: obash's, then zsh's when it is installed (whose final screen
/// must then be obash's). `rc` is sourced after [`TRAP_RC`], the screen is
/// cleared, then `before` brings the editor to where it waits for a key.
fn drawn_before_trap(
	rc: &str,
	before: impl Fn(&mut Pty) -> io::Result<()>,
	signal: impl Fn(&mut Pty) -> io::Result<()>,
) -> Vec<String> {
	let rc = format!("{TRAP_RC}{rc}");
	let mut seen: Vec<String> = Vec::new();
	let mut run = |pty: &mut Pty| -> io::Result<()> {
		pty.wait_raw(TIMEOUT)?;
		pty.write(". ~/.zshrc\r")?;
		pty.read_until("RCDONE", TIMEOUT)?;
		pty.zle_sync(TIMEOUT)?;
		keys(pty, "\x0c")?;
		before(pty)?;
		wait_shell_blocked(pty.pid());
		let start = pty.output().len();
		signal(pty)?;
		pty.read_until(TRAP, TIMEOUT)?;
		let all = pty.output();
		let end = all.rfind(TRAP).unwrap_or(all.len());
		seen.push(all[start.min(end)..end].to_owned());
		Ok(())
	};
	if have_real_zsh() {
		let (o, r) =
			differential(spawn(false, &rc), spawn(true, &rc), &mut run).expect("pty session");
		let (ours, real) = (printable(&seen[0]), printable(&seen[1]));
		assert_eq!(ours, real, "text obash (left) and zsh (right) wrote before the trap");
		assert_eq!(o, r, "obash screen:\n{o}\n--- zsh screen:\n{r}");
	} else {
		let mut ours = spawn(false, &rc).spawn().expect("spawn obash");
		run(&mut ours).expect("pty session");
	}
	seen
}

/// `raw` without terminal control: escape sequences (CSI, OSC, charset
/// selection) and control characters dropped.
fn printable(raw: &str) -> String {
	let mut out = String::new();
	let mut it = raw.chars();
	while let Some(c) = it.next() {
		match c {
			'\x1b' => match it.next() {
				Some('[') => {
					for c in it.by_ref() {
						if ('@'..='~').contains(&c) {
							break;
						}
					}
				},
				Some(']') => {
					while let Some(c) = it.next() {
						if c == '\x07' {
							break;
						}
						if c == '\x1b' {
							it.next();
							break;
						}
					}
				},
				Some('(' | ')') => {
					it.next();
				},
				_ => {},
			},
			c if c.is_control() => {},
			c => out.push(c),
		}
	}
	out
}

/// A `SIGWINCH` that leaves the size as it was, while the line editor waits
/// for a key: zsh's handler draws nothing (`resetzle` stays unset,
/// utils.c:1866-1886), so the `WINCH` trap's output is the first thing
/// written after the signal. Checked against zsh 5.9 on the same pty.
#[test]
fn a_resize_signal_at_the_same_size_draws_nothing_before_the_trap() {
	let seen = drawn_before_trap(
		"",
		|pty| keys(pty, "echo a long line of text"),
		|pty| pty.signal(libc::SIGWINCH),
	);
	for (shell, drawn) in ["obash", "zsh"].iter().zip(&seen) {
		assert_eq!(drawn, "", "{shell} drew before the trap");
	}
}

/// zsh compares the terminal's size with the size the shell held before
/// its `SIGWINCH` handler (`resetzle`, utils.c:1866-1877), and a positive
/// `COLUMNS` assignment changes the held width (`adjustcolumns`,
/// utils.c:1833-1837): a `SIGWINCH` after `COLUMNS=52` on an 80-column
/// terminal that kept its size draws the line again before the trap.
/// Expected from zsh 5.9 on the same pty.
#[test]
fn a_resize_signal_after_a_columns_assignment_draws_the_line_before_the_trap() {
	let seen = drawn_before_trap(
		"",
		|pty| {
			keys(pty, "COLUMNS=52\r")?;
			keys(pty, "print HOLD")
		},
		|pty| pty.signal(libc::SIGWINCH),
	);
	for (shell, drawn) in ["obash", "zsh"].iter().zip(&seen) {
		assert!(printable(drawn).contains("PQ> print HOLD"), "{shell} did not redraw: {drawn:?}");
	}
}

/// A resize to no rows is a size change too: zsh draws the line again
/// before the trap, at the columns the terminal gives and the lines
/// `adjustlines` falls back to (utils.c:1814-1818). Expected from zsh 5.9
/// on the same pty.
#[test]
fn a_resize_to_no_rows_draws_the_line_before_the_trap() {
	let seen = drawn_before_trap("", |pty| keys(pty, "print HOLD"), |pty| pty.resize(0, 40));
	for (shell, drawn) in ["obash", "zsh"].iter().zip(&seen) {
		assert!(printable(drawn).contains("PQ> print HOLD"), "{shell} did not redraw: {drawn:?}");
	}
}

/// Inside a widget, `zle recursive-edit` and `read -k` wait for a key as
/// the prompt does, and zsh takes a `SIGWINCH` there (`getbyte` lets
/// signals in, zle_main.c:619-622): the line is drawn again at the new
/// size before the trap. Expected from zsh 5.9 on the same pty.
#[test]
fn a_resize_while_a_widget_waits_for_a_key_draws_the_line_before_the_trap() {
	const IN: &str = "\x1b]9999;in\x07";
	for body in ["zle recursive-edit", "read -k 1 got"] {
		let rc =
			format!("w() {{ print -rn -- $'\\e]9999;in\\a'; {body} }}\nzle -N w\nbindkey '^T' w\n");
		let seen = drawn_before_trap(
			&rc,
			|pty| {
				keys(pty, "print HOLD")?;
				pty.write("\x14")?;
				pty.read_until(IN, TIMEOUT).map(drop)
			},
			|pty| pty.resize(24, 40),
		);
		for (shell, drawn) in ["obash", "zsh"].iter().zip(&seen) {
			assert!(printable(drawn).contains("PQ> "), "{body}: {shell} did not redraw: {drawn:?}");
		}
	}
}

/// Incremental search and the named-command minibuffer wait for a key
/// with a status line under the edited line: zsh draws both again before
/// the trap (`ZLE_CMD_REFRESH` is a plain `zrefresh`). Expected from zsh
/// 5.9 on the same pty.
#[test]
fn a_resize_in_a_minibuffer_draws_the_status_line_before_the_trap() {
	for (typed, status) in [("\x12HIST", "bck-i-search: HIST_"), ("\x1bxred", "execute: red_")] {
		let seen = drawn_before_trap(
			"",
			|pty| {
				keys(pty, "print HISTX\r")?;
				pty.write(typed)?;
				pty.wait_screen(TIMEOUT, |s| s.contents().contains(status))
					.map(drop)
			},
			|pty| pty.resize(24, 40),
		);
		for (shell, drawn) in ["obash", "zsh"].iter().zip(&seen) {
			assert!(printable(drawn).contains(status), "{typed:?}: {shell} drew {drawn:?}");
		}
	}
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
	// The command inherits the shell's `zle -F` handler. Its editor could take
	// the request that `Pty::zle_sync` makes to the shell.
	let rc = "zmodload zsh/zpty\ncap() { zpty v 'zle -F $_zle_sync_fd; vared -c x; print -r -- \
	          \"got:${x}:end\"'; zpty -w v $'typed\\r'; sleep 0.5; zpty -r -m v out '*:end*'; \
	          print -r -- st=$? ${${out##*got:}%%:end*}; zpty -d v }\n";
	let (ours, real) = match screens(rc, |pty| keys(pty, "cap\r")) {
		Ok(s) => s,
		Err(e) => panic!("pty session failed: {e}"),
	};
	assert!(ours.contains("st=0 typed"), "{ours}");
	if let Some(real) = real {
		assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
	}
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
/// editor: where the terminal's echoing modes begin and end, and the keys
/// that come in the same write as the `^C`. Linux only: the terminal side's
/// modes are read through `/proc/PID/fd/0`.
#[cfg(target_os = "linux")]
mod ctrl_c_and_the_next_editor {
	#[cfg(not(feature = "test-support"))]
	compile_error!(
		"tests/zle_pty.rs needs omp-shell's `test-support` feature on Linux (its timed-wait \
		 observer and work reader): run `bun run test:rs`, or pass `--features test-support`"
	);

	use std::{
		fs,
		io::{self, Write as _},
		os::{
			fd::AsRawFd,
			unix::{fs::OpenOptionsExt, process::ExitStatusExt as _},
		},
		path::{Path, PathBuf},
		process::ExitStatus,
		sync::Arc,
		time::{Duration, Instant},
	};

	use omp_shell::{
		bash::TermFlag,
		sys::{
			timed_waits::{self, Observation},
			tty,
			work::{self, Work},
		},
	};

	use crate::pty_support::{Pty, Spawn, TIMEOUT, differential, have_real_zsh, wait_blocked};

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

	/// The rc of [`ctrl_c_gives_the_terminal_back_to_the_editor_within_zshs_time`].
	/// While `~/arm` exists, `precmd` and then the next line's `zle-line-init`
	/// each make a file (`~/in-precmd`, `~/in-line-init`) and wait for a line
	/// on the FIFO `~/gate`.
	const HOLD_RC: &str = concat!(
		"mkfifo ~/gate\nexec {gate}<>~/gate\n_held=0\n",
		"precmd() {\n  [[ -e ~/arm ]] || return 0\n  _held=1\n  : >~/in-precmd\n",
		"  local n; read -r -u $gate n\n}\n",
		"zle-line-init() {\n  (( _held )) || return 0\n  _held=0\n  : >~/in-line-init\n",
		"  local n; read -r -u $gate n\n}\nzle -N zle-line-init\n",
	);

	/// `(echo, canonical input)` of terminal `term`.
	fn modes(term: &fs::File) -> io::Result<(bool, bool)> {
		let attrs = tty::attrs(term.as_raw_fd())?;
		Ok((attrs.get(TermFlag::Echo), attrs.get(TermFlag::Icanon)))
	}

	/// The modes of terminal `term` once a hook of [`HOLD_RC`] has made
	/// `~/name` and the shell sleeps in the hook's wait on `~/gate`
	/// ([`asleep`], with obash's `work`). Each look feeds the screen, which
	/// answers the shell's terminal queries, and ends the wait once the shell
	/// has ended.
	fn held(
		pty: &mut Pty,
		home: &Path,
		name: &str,
		term: &fs::File,
		work: Option<&work::Reader>,
	) -> io::Result<(bool, bool)> {
		let deadline = Instant::now() + TIMEOUT;
		while !home.join(name).exists() {
			match pty.wait(Duration::ZERO) {
				Ok(status) => return Err(ended(status)),
				Err(e) if e.kind() == io::ErrorKind::TimedOut => {},
				Err(e) => return Err(e),
			}
			if Instant::now() >= deadline {
				return Err(io::Error::new(io::ErrorKind::TimedOut, format!("no ~/{name}")));
			}
			std::thread::sleep(Duration::from_millis(5));
		}
		asleep(pty, work, true)?;
		modes(term)
	}

	/// Each thread of process `pid`, in the order of its id: (tid, state,
	/// voluntary switches, involuntary switches), from
	/// `/proc/PID/task/TID/status`. A thread gone since the listing is left
	/// out.
	fn threads(pid: i32) -> io::Result<Vec<(String, String, String, String)>> {
		let mut look = Vec::new();
		for task in fs::read_dir(format!("/proc/{pid}/task"))? {
			let tid = task?.file_name().to_string_lossy().into_owned();
			let Ok(status) = fs::read_to_string(format!("/proc/{pid}/task/{tid}/status")) else {
				continue;
			};
			let field = |name: &str| {
				let value = status.lines().find_map(|line| line.strip_prefix(name));
				value.unwrap_or("?").trim().to_owned()
			};
			look.push((
				tid,
				field("State:"),
				field("voluntary_ctxt_switches:"),
				field("nonvoluntary_ctxt_switches:"),
			));
		}
		look.sort_unstable();
		Ok(look)
	}

	/// Wait until the shell has nothing left to do but wait for the test.
	///
	/// Every thread must sleep through two looks in a row ([`threads`]): the
	/// same threads, each `S` at both, with the same switch counts. One look
	/// reads the threads one by one, and a thread can wake another between
	/// two reads; a thread that sleeps at both looks and was not switched
	/// out between them did not run, so all of them slept at once between
	/// the looks, and none was giving a wake, which takes a running thread.
	///
	/// With `work`, the looks leave out obash's engine, the main thread,
	/// which runs the drive loop: its park times out while the shell idles
	/// (`process::wait_runnable`), so its state and switch counts move each
	/// time the looks are further apart than that time-out, which a CPU
	/// shared with heavier work makes them. Its counts stand in for it, from
	/// a read of them on: it must neither turn a vproc nor hand off a write
	/// or a spawn, which it can also do outside a turn (a park advances
	/// orphaned output, the drive loop polls host callouts). Any of them
	/// starts the wait over. The looks start once it has parked since that
	/// read: a turn it was in ended before that park, so none runs past the
	/// looks. After the second look it must enter two more parks: a park is
	/// counted on entry, before the orphaned output it advances, so only the
	/// entry of the second shows that the first has done that and waited.
	/// The counts are then read again, after that entry was seen, since a
	/// read loads writes and spawns before parks. Natively, a wake it gave
	/// another thread before that thread's second read shows in that
	/// thread's look, as `R` or as moved switch counts. gVisor shows a thread
	/// woken but not yet run sleeping, with switch counts that never move.
	/// For the engine that loses nothing, since it turns before it parks
	/// again; a helper woken that way looks settled to this wait. With
	/// `reject_spins`, a spin ends the wait with the counts: a busy loop would
	/// never let the engine settle. Before `^C` the terminal's writer and
	/// stdout's can each still owe a wake, whose two retries a healthy engine
	/// counts as a spin. Each look feeds the screen.
	fn asleep(pty: &mut Pty, work: Option<&work::Reader>, reject_spins: bool) -> io::Result<()> {
		let pid = pty.pid();
		let engine = pid.to_string();
		let deadline = Instant::now() + TIMEOUT;
		let start = work.map(work::Reader::read);
		// The read the engine may not move after, and whether it has parked
		// since; without `work` there is no engine to wait for.
		let mut since = start;
		let mut parked = work.is_none();
		let mut last = Vec::new();
		// Once two looks in a row were equal: the parks read after the second.
		let mut settling: Option<u64> = None;
		loop {
			let now = work.map(work::Reader::read);
			if reject_spins
				&& let (Some(start), Some(now)) = (start, now)
				&& now.spins != start.spins
			{
				return Err(io::Error::other(format!(
					"obash's engine spun while the test waited for it to sleep: {:?}",
					now.since(start)
				)));
			}
			if let (Some(first), Some(now)) = (since, now) {
				if moved(first, now) {
					since = Some(now);
					parked = false;
					settling = None;
					last.clear();
				} else if now.parks > first.parks {
					parked = true;
				}
			}
			if let (Some(parks), Some(reader), Some(first), Some(now)) = (settling, work, since, now) {
				if now.parks >= parks + 2 {
					let closing = reader.read();
					if !moved(first, closing) {
						return Ok(());
					}
					since = Some(closing);
					parked = false;
					settling = None;
					last.clear();
				}
			} else if parked {
				let mut look = threads(pid)?;
				let listed = !look.is_empty();
				if work.is_some() {
					look.retain(|(tid, ..)| *tid != engine);
				}
				let slept = listed && look.iter().all(|(_, state, ..)| state.starts_with('S'));
				if slept && look == last {
					let Some(reader) = work else {
						return Ok(());
					};
					settling = Some(reader.read().parks);
				}
				last = look;
			}
			match pty.wait(Duration::ZERO) {
				Ok(status) => return Err(ended(status)),
				Err(e) if e.kind() == io::ErrorKind::TimedOut => {},
				Err(e) => return Err(e),
			}
			if Instant::now() >= deadline {
				let looked = match work {
					Some(_) => "threads but its engine",
					None => "threads",
				};
				return Err(io::Error::new(
					io::ErrorKind::TimedOut,
					format!(
						"the shell did not settle: its {looked} (tid, state, voluntary and involuntary \
						 switches) {last:?}; obash's work {now:?}"
					),
				));
			}
			std::thread::sleep(Duration::from_millis(5));
		}
	}

	/// Whether obash's engine turned a vproc, or handed off a write or a
	/// spawn, between the reads `first` and `now`.
	const fn moved(first: Work, now: Work) -> bool {
		now.turns != first.turns || now.writes != first.writes || now.spawns != first.spawns
	}

	/// The error for a shell that ended before the test was done with it.
	fn ended(status: ExitStatus) -> io::Error {
		if status.signal() == Some(libc::SIGSYS) {
			return io::Error::other(
				"the shell was killed by SIGSYS: it, or a process it started, made a sleep or \
				 timed-wait call, which this session's seccomp filter does not let run",
			);
		}
		io::Error::other(format!("the shell ended ({status}) before the test was done with it"))
	}

	/// `e`, or the end of the shell if it has ended: a session that fails
	/// because its shell died says why.
	fn or_ended(pty: &mut Pty, e: io::Error) -> io::Error {
		match pty.wait(Duration::ZERO) {
			Ok(status) => ended(status),
			Err(_) => e,
		}
	}

	/// Let the hook that waits on `~/gate` go on. The open does not wait:
	/// with no shell holding the FIFO open it fails (`ENXIO`).
	fn release(home: &Path) -> io::Result<()> {
		fs::OpenOptions::new()
			.write(true)
			.custom_flags(libc::O_NONBLOCK)
			.open(home.join("gate"))?
			.write_all(b"\n")
	}

	/// The file obash counts its engine's work in ([`work::ENV`]), in its
	/// home directory.
	const WORK_FILE: &str = ".work";

	/// The variable in which a runner that builds obash twice names the
	/// test-support build ([`obash_test_support`]): Bazel's `zle_pty_test`
	/// names `:obash_test_support` there, as `CARGO_BIN_EXE_obash` names the
	/// product `:obash` that the file's other tests run.
	const OBASH_TEST_SUPPORT: &str = "CARGO_BIN_EXE_obash_test_support";

	/// The obash this test runs, as an absolute path: a build with
	/// omp-shell's `test-support` feature, the only one that publishes its
	/// engine's work ([`work::ENV`]). Bazel builds it apart from the product
	/// obash and names it in [`OBASH_TEST_SUPPORT`]. Cargo builds one obash
	/// per package, in the same build as this crate and with its features,
	/// which hold `test-support` wherever this module compiles; without the
	/// variable, a test that Cargo built runs that obash, as the file's
	/// other tests do.
	///
	/// # Panics
	///
	/// When the variable is unset and Cargo did not build this test (`CARGO`
	/// was not in its build's environment): the obash the runner gives the
	/// file's other tests may then be the product build, which publishes
	/// nothing.
	fn obash_test_support() -> PathBuf {
		match std::env::var_os(OBASH_TEST_SUPPORT) {
			// Bazel's path is relative to the runfiles directory, the test's
			// working directory, and the shell starts in its home.
			Some(path) => std::path::absolute(path).expect("the test-support obash's absolute path"),
			None if option_env!("CARGO").is_some() => PathBuf::from(crate::pty_support::obash()),
			None => panic!(
				"{OBASH_TEST_SUPPORT} is unset: this test runs obash built with omp-shell's \
				 `test-support` feature, and only a test that Cargo built, whose one obash has the \
				 test's features, may leave it unset"
			),
		}
	}

	/// [`super::interactive`] of the real zsh, or of the test-support obash
	/// ([`obash_test_support`]) as `zsh`, with [`HOLD_RC`]. Its shell, and
	/// every process it starts, runs under the crate's timed-wait filter in
	/// `mode`: the spawn, and the channel that yields the observer once the
	/// shell has started. obash also counts its engine's work into
	/// [`WORK_FILE`].
	fn observed(real: bool, mode: timed_waits::Mode) -> io::Result<(Spawn, timed_waits::Channel)> {
		let (setup, channel) = timed_waits::Setup::new(mode)?;
		let setup = Arc::new(setup);
		// SAFETY: `install_in_child` is async-signal-safe and is the child's
		// last step before exec.
		let step = Arc::new(move || unsafe { setup.install_in_child() });
		let shell = if real {
			Spawn::real_zsh()
		} else {
			Spawn::obash_at(obash_test_support(), "zsh")
		};
		let spawn = super::interactive(shell, HOLD_RC).child_step(step);
		if real {
			return Ok((spawn, channel));
		}
		let file = spawn.home().join(WORK_FILE);
		Ok((spawn.env(work::ENV, file), channel))
	}

	/// What [`session`] reads of one shell: the modes in `precmd` and in
	/// `zle-line-init`, what the observer saw in between, and obash's work
	/// there.
	type Seen = ([(bool, bool); 2], Observation, Option<Work>);

	/// One session after `start()`: arm the holds, type `^C` once the shell
	/// sleeps in its key wait, read the modes at each hold and what
	/// `observer` saw in between, then finish the line. With `work`, the
	/// file obash counts its engine's work in, also the work of that span.
	fn session(
		pty: &mut Pty,
		home: &Path,
		observer: &timed_waits::Observer,
		work: Option<&Path>,
	) -> io::Result<Seen> {
		start(pty)?;
		let term = terminal_of(pty.pid())?;
		let reader = work.map(work::Reader::open).transpose()?;
		fs::write(home.join("arm"), "")?;
		asleep(pty, reader.as_ref(), false)?;
		let before = observer.settled(TIMEOUT)?;
		let work_before = reader.as_ref().map(work::Reader::read);
		pty.write("\x03")?;
		let in_precmd = held(pty, home, "in-precmd", &term, reader.as_ref())?;
		fs::remove_file(home.join("arm"))?;
		release(home)?;
		let in_line_init = held(pty, home, "in-line-init", &term, reader.as_ref())?;
		let after = observer.settled(TIMEOUT)?;
		let work_after = reader.as_ref().map(work::Reader::read);
		release(home)?;
		pty.zle_sync(TIMEOUT)?;
		pty.write("echo $?\r")?;
		pty.zle_sync(TIMEOUT)?;
		let work = work_after
			.zip(work_before)
			.map(|(last, first)| last.since(first));
		Ok(([in_precmd, in_line_init], after.since(before), work))
	}

	/// After `^C` at the prompt each shell gives the terminal its own modes,
	/// which echo, until its next line editor takes it back: a key typed in
	/// between is echoed by the kernel. obash does both where zsh does: the
	/// shell's modes are in effect while `precmd` runs, the editor's once the
	/// editor has queued the next line's display and runs `zle-line-init`.
	/// Neither shell waits on time there ([`timed_waits`] names the calls).
	/// Where the kernel offers seccomp user notification, obash and the
	/// processes it starts make no more such calls from the `^C` to
	/// `zle-line-init` than zsh's, which make none. Elsewhere (gVisor) such a
	/// call ends the process that makes it, anywhere in the session, and a
	/// child process ended so goes unseen. obash's engine does in that span
	/// the work of a healthy one ([`work`]): no wake lost to its park's
	/// timeout, no pass that spins, no wait for its readiness thread, and
	/// only the display's writes handed to its writer thread. No clock is
	/// compared: the harness's bound on each wait ([`TIMEOUT`]) is the one
	/// exposure to time.
	#[test]
	fn ctrl_c_gives_the_terminal_back_to_the_editor_within_zshs_time() {
		/// `(echo, canonical input)` of the shell's modes.
		const SHELL: (bool, bool) = (true, true);
		/// `(echo, canonical input)` of the line editor's modes.
		const EDITOR: (bool, bool) = (false, false);
		/// The display writes obash's engine hands its writer thread between
		/// `^C` and `zle-line-init`: the end of the abandoned line
		/// (`trashzle`), the `PROMPT_SP` mark and the next prompt.
		const WRITES: u64 = 3;
		assert!(have_real_zsh(), "no real zsh to compare with");
		let mode = timed_waits::Mode::for_this_kernel();
		let (obash, obash_channel) = observed(false, mode).expect("the obash spawn");
		let (zsh, zsh_channel) = observed(true, mode).expect("the zsh spawn");
		let homes = [obash.home().to_owned(), zsh.home().to_owned()];
		let work_file = homes[0].join(WORK_FILE);
		let mut channels = [Some(obash_channel), Some(zsh_channel)];
		// Per shell, obash's first.
		let mut seen: Vec<Seen> = Vec::new();
		let run = |pty: &mut Pty| -> io::Result<()> {
			let i = seen.len();
			let channel = channels[i].take().expect("one channel per session");
			let observer = channel.start().map_err(|e| or_ended(pty, e))?;
			let work = (i == 0).then_some(work_file.as_path());
			let got = session(pty, &homes[i], &observer, work).map_err(|e| or_ended(pty, e))?;
			seen.push(got);
			Ok(())
		};
		let (ours, real) = match differential(obash, zsh, run) {
			Ok(s) => s,
			Err(e) => panic!("pty session failed: {}", mode.explain(e)),
		};
		let [(obash_modes, obash_seen, obash_work), (zsh_modes, zsh_seen, _)] = [seen[0], seen[1]];
		assert_eq!(
			zsh_modes,
			[SHELL, EDITOR],
			"zsh's modes (echo, canonical input) in precmd and in zle-line-init after ^C"
		);
		assert_eq!(
			obash_modes, zsh_modes,
			"obash's modes (echo, canonical input) in precmd and in zle-line-init after ^C, then \
			 zsh's"
		);
		match (obash_seen, zsh_seen) {
			(Observation::Counted(obash_calls), Observation::Counted(zsh_calls)) => {
				assert_eq!(
					zsh_calls, 0,
					"zsh's sleep and timed-wait calls between ^C and zle-line-init"
				);
				assert!(
					obash_calls <= zsh_calls,
					"obash made {obash_calls} sleep or timed-wait calls between ^C and zle-line-init, \
					 zsh {zsh_calls}"
				);
			},
			// The filter ends a process at its first such call: both sessions
			// ran to the end, so neither shell made one.
			(Observation::Killing, Observation::Killing) => {},
			other => panic!("the two sessions were observed in different modes: {other:?}"),
		}
		let work = obash_work.expect("obash's work counts");
		assert_eq!(
			(work.lost, work.spins, work.writes, work.spawns, work.timers, work.waits),
			(0, 0, WRITES, 0, 0, 0),
			"obash's engine between ^C and zle-line-init: (wakes lost to its park's timeout, passes \
			 that spun, display writes handed to its writer thread, externals started, host timers \
			 and timed wakes armed or fired, waits for its readiness thread)"
		);
		assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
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
