//! The emacs-style, word, region, argument, undo, minibuffer and other
//! non-vi builtin widgets (zsh 5.9 `zle_misc.c`, `zle_word.c`,
//! `zle_move.c`, `zle_main.c`, `zle_utils.c`, `deltochar.c`) in `obash`
//! invoked as `zsh -f -i`, against the real `/bin/zsh -f -i` on the same
//! pty session: same rc file, same keys; the final screens must match.
//!
//! Cases type a marker (`,`) after a motion to show where the cursor went,
//! and accept lines (`echo …`) so the buffer is printed.

#![cfg(unix)]

mod pty_support;
mod zsh_oracle;

use std::{io, time::Duration};

use pty_support::{Pty, Spawn, TIMEOUT, ZLE_SYNC_SCRIPT, differential, have_real_zsh};

/// The pause between keys.
const KEY: Duration = Duration::from_millis(60);

/// Bindings for the widgets emacs mode leaves unbound.
const BINDS: &str =
	"bindkey -e\nbindkey '^Xf' emacs-forward-word\nbindkey '^Xb' emacs-backward-word\nbindkey \
	 '^Xd' delete-word\nbindkey '^Xh' backward-delete-word\nbindkey '^Xt' \
	 gosmacs-transpose-chars\nbindkey '^Xk' kill-region\nbindkey '^Xa' deactivate-region\nbindkey \
	 '^Xl' backward-kill-line\nbindkey '^Xc' copy-prev-shell-word\nbindkey '^Xp' \
	 push-line-or-edit\nbindkey '^Xi' push-input\nbindkey '^Xn' universal-argument\nbindkey '^XB' \
	 argument-base\nbindkey '^Xy' redo\nbindkey '^Xs' split-undo\nbindkey '^X#' \
	 pound-insert\nbindkey '^[^M' self-insert-unmeta\n";

/// `zsh -f -i` with `PS1`/`RPS1` and the rc file (the bindings, then
/// `rc`), sourced with `.` as the first command since `-f` skips
/// `.zshrc`, in its own home directory: the prompt (`%~`) reads `~`
/// wherever the tests run.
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
		.env_remove("EDITOR")
		.env_remove("VISUAL")
		.rc_file(".zshrc", format!("{BINDS}{rc}\n. ~/{ZLE_SYNC_SCRIPT}\nprint -r -- RCDONE\n"))
		.zle_sync()
		.cwd(home)
		.size(24, 80)
}

/// Type `text` key by key and wait until the line editor has handled it.
fn keys(pty: &mut Pty, text: &str) -> io::Result<()> {
	pty.type_keys(text, KEY)?;
	pty.zle_sync(TIMEOUT)
}

/// One step of a case: keys, and what to wait for once they are typed.
#[derive(Clone, Copy)]
enum Step<'a> {
	/// The line editor has handled the keys ([`keys`]).
	Keys(&'a str),
	/// The keys end at zsh's question before a long listing (`zsh: do you
	/// wish to see all …?`), shown in full. The [`Pty::zle_sync`] handler
	/// does not run while the question waits for its answer: zsh redraws
	/// the line then (`raw_getbyte` after a handler), which uses up the
	/// redraw the listing asked for, so after the listing zsh would wait in
	/// the cooked mode the listing printed in.
	Asks(&'a str),
	/// [`Step::Asks`], then the [`Pty::zle_sync`] handler runs while the
	/// question waits for its answer, and the line editor redraws the line
	/// after it (its display was invalidated by the question). Each wait
	/// is for an event: the question on the screen, the handler's answer,
	/// then the redraw's bytes (the first output after the answer), then the
	/// editor waiting for a key again (a second answer: the whole redraw
	/// was written). Each is bounded by [`TIMEOUT`], as every wait of the
	/// harness is: an editor that does not redraw fails the test there.
	AsksThenHandler(&'a str),
}

/// Run `drive` against both shells after sourcing the rc file; the final
/// screens (`None` for zsh when it is not installed).
fn screens(
	rc: &str,
	drive: impl Fn(&mut Pty) -> io::Result<()>,
) -> io::Result<(String, Option<String>)> {
	let run = |pty: &mut Pty| -> io::Result<()> {
		// Do not send input until the line editor, rather than the kernel's
		// canonical/echoing line discipline, owns the terminal.
		pty.wait_raw(TIMEOUT)?;
		pty.type_keys(". ~/.zshrc\r", KEY)?;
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

/// Assert both screens are the same after typing each of `lines`, each
/// read once the line editor has handled the keys and waits for the next
/// one ([`Step::Keys`]); obash's screen.
fn same(rc: &str, lines: &[&str]) -> String {
	let steps: Vec<Step<'_>> = lines.iter().map(|l| Step::Keys(l)).collect();
	same_steps(rc, &steps)
}

/// [`same`] for cases with [`Step::Asks`] steps.
fn same_steps(rc: &str, steps: &[Step<'_>]) -> String {
	let drive = |pty: &mut Pty| -> io::Result<()> {
		for step in steps {
			match *step {
				Step::Keys(k) => keys(pty, k)?,
				Step::Asks(k) => {
					pty.type_keys(k, KEY)?;
					// The screen drops trailing blanks: the question ends `?`.
					pty.wait_screen_contains(" lines)?", TIMEOUT)?;
				},
				Step::AsksThenHandler(k) => {
					pty.type_keys(k, KEY)?;
					pty.wait_screen_contains(" lines)?", TIMEOUT)?;
					pty.zle_sync(TIMEOUT)?;
					pty.read_some(TIMEOUT)?;
					pty.zle_sync(TIMEOUT)?;
				},
			}
		}
		Ok(())
	};
	let (ours, real) = match screens(rc, drive) {
		Ok(s) => s,
		Err(e) => panic!("pty session failed: {e}"),
	};
	if let Some(real) = real {
		assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
	}
	ours
}

#[test]
fn word_motions_and_wordchars() {
	same("", &[
		// M-f, M-f, M-2 M-b, M-- M-f (backwards), M-b M-b from the end.
		"echo foo/bar baz.qux-1 x\x01\x1bf,\x1bf,\x1b2\x1bb,\x1b-\x1bf,\x05\x1bb\x1bb!\r",
		// emacs-forward-word / emacs-backward-word with counts.
		"echo aa bb cc dd\x01\x18f,\x1b2\x18f,\x05\x18b,\x1b-\x1b2\x18b,\r",
		"WORDCHARS=''\r",
		"echo foo/bar baz.qux\x1bb,\x1bb,\x05\x1b\x08\x1b\x08\r",
	]);
}

#[test]
fn select_word_style_widgets() {
	// The shell-function word widgets (`forward-word-match` & co. through
	// `match-words-by-style`), styles set by `select-word-style` (zstyle).
	let rc = "autoload -Uz select-word-style\nselect-word-style bash\n";
	same(rc, &[
		"echo foo/bar-baz qux\x1bb,\x1bb,\x05\x17\r",
		"select-word-style shell\r",
		"echo 'a b' c\x1bb,\x1bb,\x05\x1b\x08\r",
		"zstyle ':zle:*' word-style space\r",
		"echo foo/bar baz\x1bb,\x01\x1bf,\r",
	]);
}

#[test]
fn word_kills_and_deletes() {
	same("", &[
		// Two backward-kill-words append to one kill; M-d; yank twice.
		"echo one two three four\x1b\x08\x17\x01\x1bf\x1bd\x19\x19\r",
		// A count, then yank and yank-pop through the ring.
		"echo aa bb cc\x01\x1bf\x1b2\x1bd\x19\x1by,\r",
		// delete-word and backward-delete-word do not touch the kill ring.
		"echo aa bb cc\x18h\x01\x1bf\x18d\x19\r",
		"echo x y z\x1b-\x1bd,\x1b-\x17,\r",
	]);
}

#[test]
fn case_changes() {
	same("", &[
		"echo hello wORLD 3rd\x01\x1bf\x1bu\x1bl\x1bc,\x05\x1b-\x1b2\x1bu,\r",
		"echo élan ÉTÉ\x01\x1bf\x1bc\x1bc,\r",
	]);
}

#[test]
fn transposes() {
	same("", &[
		"echo aa bb cc\x1bt,\x02\x02\x02\x02\x02\x02\x1b2\x1bt,\r",
		"echo aa bb\x01\x1b-\x1bt,\r",
		"echo abc\x14\x02\x02\x14,\x1b3\x14\r",
		"echo abc\x18t\x01\x18t,\r",
	]);
}

#[test]
fn region_widgets() {
	same("", &[
		// set-mark, copy-region-as-kill, yank.
		"echo one two three\x01\x1bf\x00\x1bf\x1bw\x05 \x19\r",
		// exchange-point-and-mark.
		"echo one two\x01\x1bf\x00\x05\x18\x18,\r",
		// quote-region, kill-region.
		"echo a 'b' c\x02\x02\x02\x02\x02\x00\x05\x1b\",\r",
		"echo one two three\x01\x1bf\x00\x1bf\x18k\x05 \x19\r",
		// A deactivated region is still the region for kill-region.
		"echo one two\x01\x1bf\x00\x1bf\x18a\x18k,\r",
		// quote-line.
		"echo it's\x1b'\r",
	]);
}

#[test]
fn whole_line_kills() {
	same("", &[
		"echo abc def\x02\x02\x18l\x19\x19\r",
		"junk\x15echo ok\r",
		"junk\x0bx\x18\x0becho kb\x01\x19\r",
		"echo a\x1b\rb\x1b\rc\x02\x02\x02\x18l\x18l,\r",
		"echo a\x1b\rb\x1b\rc\x1b\x30\x0b,\r",
	]);
}

#[test]
fn copy_prev_words() {
	same("", &[
		"echo foo-bar baz \x1b\x1f\x1b3\x1b\x1f\r",
		"echo 'a b' c \x18c\r",
		"echo 'a b' \"c d\"\x1b2\x18c\x02\x02\x02\x02\x18c\r",
	]);
}

#[test]
fn accept_and_hold() {
	same("", &["echo held\x1ba", "\x05!\r"]);
}

#[test]
fn push_line_and_get_line() {
	same("", &["echo second\x11echo first\r", "\r", "abc\x11xyz\x1bg\x01echo \r"]);
}

#[test]
fn push_line_or_edit_on_a_continuation_line() {
	same("", &["if true\rthen echo hi\x18p", "\rfi\r", "echo $?\r"]);
}

#[test]
fn push_input_on_a_continuation_line() {
	same("", &["if true\rthen echo in\x18i", "\r", " ; fi\r"]);
}

#[test]
fn accept_line_and_down_history() {
	same("", &["echo h1\r", "echo h2\r", "\x10\x10\x0f", "\r"]);
}

#[test]
fn overwrite_mode() {
	same("", &["echo abcdef\x01\x1bf\x14\x18\x0fXY\x18\x0fZ\r"]);
}

#[test]
fn numeric_arguments() {
	same("", &[
		"echo \x1b1\x1b2x\r",
		"echo \x18na\x18n\x18nb\x18n3c\r",
		"echo \x1b-\x1b-x,\x1b-2\x08,\r",
		"echo \x1b1\x1b6\x18B\x1b1\x1b0y\r",
		"echo 12345\x1b3\x1b-\x08\r",
	]);
}

#[test]
fn undo_redo_and_split_undo() {
	same("", &[
		"echo abc\x17xyz\x1f,\x1f\x18y\x18y\r",
		"echo one two\x1b\x08\x1b\x08\x18u\x18u\x1f\r",
		"echo a\x18sb\x1f\r",
	]);
}

#[test]
fn execute_named_cmd() {
	use Step::{Asks, Keys};
	same_steps("", &[
		// A unique prefix completes on accept.
		Keys("echo aa bb\x01\x1bxforward-wo\r,\x1bz,\r"),
		// Space completes as far as it is unique; ^D lists the matches.
		Keys("\x1bxkill-\x04"),
		Keys("\x07"),
		Keys("\x1bxup \x07"),
		Keys("\x1bxkill-w\x17\x08\x08"),
		Keys("\x07echo end\r"),
		// Every name: too many for the screen, so zsh asks first.
		Asks("\x1bx\x04"),
		Keys("n"),
		Asks("\x04"),
		Keys("y"),
		Keys("\x07echo after\r"),
	]);
}

#[test]
fn execute_named_cmd_listing_options() {
	// The name list laid out packed, rows first, and without
	// ALWAYS_LAST_PROMPT; AUTO_LIST off lists only on request.
	same("setopt listpacked\n", &[
		"\x1bxvi-\x04",
		"\x07setopt listrowsfirst\r",
		"\x1bxhistory-\x04",
		"\x07setopt noalwayslastprompt noautolist\r",
		"\x1bxkill-\t",
		"\x04",
		"\x07echo end\r",
	]);
}

#[test]
fn execute_named_cmd_from_vi_command_mode() {
	// `:` in vicmd reads the name in `main` (viins), where `vi-cmd-mode`
	// accepts it; the keymap goes back to vicmd afterwards.
	same("bindkey -v\n", &["echo abc\x1b:backward-ch\x1bx", "i,\r", "\x1b:nosuch\x1b\x07", "i,\r"]);
}

#[test]
fn where_is_and_describe_key() {
	same("", &[
		"\x1bxwhere-is\rforward-word\r",
		"\x1bxwhere-is\rredo\r",
		"\x1bxdescribe-key-briefly\r\x1bf",
		"echo é\x02\x18=",
		"\x15\x05\x18=",
		"\x15echo done\r",
	]);
}

#[test]
fn which_command_and_run_help() {
	same("alias run-help=print\n", &["ls -l\x1b?", "\x15echo a; print -r x\x1bh", "\r"]);
}

#[test]
fn bracketed_paste() {
	same("", &[
		"echo \x1b[200~pasted 'text'\x1b[201~\r",
		"echo \x1b2\x1b[200~a b\x1b[201~\r",
		"echo one two\x01\x1bf\x00\x1bf\x1b[200~X\x1b[201~,\x19\r",
		"\x1bx\x1b[200~beep\x1b[201~\r",
		"\x15echo done\r",
	]);
}

#[test]
fn zle_bracketed_paste_parameter() {
	// The strings written around each line edit (shown as text here).
	same("", &[
		"zle_bracketed_paste=(X Y)\r",
		"echo b\r",
		"unset zle_bracketed_paste\r",
		"echo c\x1b[200~d\x1b[201~\r",
	]);
}

#[test]
fn bracketed_paste_magic() {
	// `bracketed-paste-magic` replays the paste through `zle -U`,
	// `.read-command` and `.self-insert`, with `split-undo` and `.undo`.
	// Sourced: the file only defines the functions. The file is the real
	// zsh's own, wherever this machine installed it.
	let Some(file) = zsh_oracle::function_file("bracketed-paste-magic") else {
		return;
	};
	let rc = format!(
		"source '{}'\nzle -N bracketed-paste bracketed-paste-magic\nzstyle ':bracketed-paste-magic' \
		 active-widgets '.self-*' 'backward-kill-word'\n",
		file.display()
	);
	// The rc file's own messages are cleared from the screen: the first
	// line asks whether the function was defined, on the compared screen
	// (the pastes end inside a quote, so a line after them would not run).
	let mut keys = vec!["whence -w bracketed-paste-magic\r"];
	keys.extend_from_slice(BPM_KEYS);
	let ours = same(&rc, &keys);
	assert!(
		ours.contains("bracketed-paste-magic: function"),
		"{} did not define bracketed-paste-magic:\n{ours}",
		file.display()
	);
}

/// Pastes with an active widget inside, then one undone.
const BPM_KEYS: &[&str] =
	&["echo \x1b[200~pasted 'text' \x17ok\x1b[201~,\r", "echo x\x1b[200~ab\x1b[201~\x1f,\r"];

#[test]
fn bracketed_paste_magic_autoloaded() {
	// As users set it up: the autoloaded file calls the function on its
	// first load (`$zsh_eval_context` ends in `loadautofunc`).
	let rc = "autoload -Uz bracketed-paste-magic\nzle -N bracketed-paste \
	          bracketed-paste-magic\nzstyle ':bracketed-paste-magic' active-widgets '.self-*' \
	          'backward-kill-word'\n";
	same(rc, BPM_KEYS);
}

#[test]
fn delete_to_char_and_zap_to_char() {
	let rc = "zmodload zsh/deltochar\nbindkey '^Xz' zap-to-char\nbindkey '^Xx' delete-to-char\n";
	same(rc, &[
		"echo abcabc\x01\x1bf\x18zb,\x18xc,\x19\r",
		"echo abcabc\x1b-\x1b2\x18xa,\r",
		"echo abc\x01\x18zq,\r",
	]);
}

#[test]
fn magic_space_and_expand_history() {
	// X03zlebindkey: magic-space on lines whose history expansion fails.
	let rc = "bindkey ' ' magic-space\n";
	same(rc, &[
		"echo hist1\r",
		"!! foo\r",
		"echo !!:1\x1b!,\r",
		"setopt interactivecomments\r",
		"echo $(( x ) x ) y\x15",
		"echo $(( ##x ) ##x ) y\x15",
		"unsetopt interactivecomments\r",
		"echo $(( x ) x ) y\x15",
		"echo $(( ##x ) ##x ) y\x15",
		"echo !nosuchevent\x1b!,\r",
	]);
}

/// `expand-cmd-path` spells the command as zsh 5.9's `findcmd` finds it.
/// After `hash -f` the entry for `p` is `$PWD/a/p`: `hash -f` skips the
/// relative element `b`, and `c` is still empty. A relative `$PATH` element
/// before the entry's directory is tried first, from the working directory,
/// so `p` expands to `b/p` (the engine took the entry). With `b/p` gone the
/// entry is the expansion, though a new search would now find `c/p`. Each
/// expansion is kept in a variable and printed with `-D` after
/// `clear-screen`: the two shells run in different temporary directories, so
/// a screen that shows an expansion in full differs between them.
#[test]
fn expand_cmd_path_tries_relative_path_elements_before_a_hash_entry() {
	let rc = "bindkey '^Xe' expand-cmd-path\nmkdir -p b c a\n: > b/p\n: > a/p\nchmod +x b/p \
	          a/p\npath=(b $PWD/c $PWD/a $path)\nhash -f\n: > c/p\nchmod +x c/p\n";
	let ours =
		same(rc, &["p\x18e\x01x=\r", "rm b/p\r", "p\x18e\x01y=\r", "\x0c", "print -rlD -- $x $y\r"]);
	let lines: Vec<&str> = ours.lines().map(str::trim_end).collect();
	assert!(lines.contains(&"b/p"), "relative element first:\n{ours}");
	assert!(lines.contains(&"~/a/p"), "then the entry, not a new search (`~/c/p`):\n{ours}");
}

#[test]
fn pound_insert_and_unmeta() {
	same("", &["echo commented\x18#", "\x10\x18#", "echo a\x1b\rb\r"]);
}

#[test]
fn read_command_from_a_widget() {
	// The second `read-command` reads `execute-named-cmd`; an empty name
	// lists every widget, so zsh asks first.
	let rc = "rcw() { zle read-command; BUFFER+=\"<$REPLY>\" }\nzle -N rcw\nbindkey '^Xq' rcw\n";
	same_steps(rc, &[Step::Asks("echo \x18q\x01\x18q\x1bx\r")]);
}

/// A `zle -F` handler that runs while the question before a long listing
/// waits for its answer (here the harness's own, [`Pty::zle_sync`]) makes
/// the line editor redraw the line after it, as zsh 5.9 does
/// (`raw_getbyte`: `trashzle` left `resetneeded`). Both shells write the
/// same bytes for it; the test waits for them ([`Step::AsksThenHandler`]).
/// (After the listing zsh then waits in cooked mode where obash waits in
/// raw mode; no test compares the terminal modes.)
#[test]
fn a_handler_while_the_listing_question_waits_redraws_as_zsh() {
	let rc = "rcw() { zle read-command; BUFFER+=\"<$REPLY>\" }\nzle -N rcw\nbindkey '^Xq' rcw\n";
	same_steps(rc, &[Step::AsksThenHandler("echo \x18q\x01\x18q\x1bx\r")]);
	same_steps("", &[Step::AsksThenHandler("echo x\x1bx\x04")]);
}

/// A step with no `zle -F` handler installed (the line editor's default
/// case: the editor waits on the terminal alone). The harness's handler is
/// removed first; once the step is done and the shell waits for a key, a
/// command line puts it back, and the screen is read once the editor waits
/// again ([`Pty::zle_sync`]).
fn without_the_handler(rc: &str, step: impl Fn(&mut Pty) -> io::Result<()>) {
	let (ours, real) = match screens(rc, |pty| {
		pty.type_keys("zle -F $_zle_sync_fd; print -r -- NO''HANDLER\r", KEY)?;
		pty.read_until("NOHANDLER", TIMEOUT)?;
		pty_support::wait_blocked(pty.pid());
		step(pty)?;
		pty_support::wait_blocked(pty.pid());
		pty.type_keys("\x15zle -F $_zle_sync_fd _zle_sync\r", KEY)?;
		pty.zle_sync(TIMEOUT)
	}) {
		Ok(s) => s,
		Err(e) => panic!("pty session failed: {e}"),
	};
	if let Some(real) = real {
		assert_eq!(ours, real, "obash screen:\n{ours}\n--- zsh screen:\n{real}");
	}
}

/// The question before a long listing, and the listing after `y`, with no
/// handler.
#[test]
fn a_long_listing_question_with_no_handler() {
	let rc =
		"LISTMAX=5\n_lm() { compadd word{01..60} }\nzle -C lm complete-word _lm\nbindkey '^T' lm\n";
	without_the_handler(rc, |pty| {
		pty.type_keys(": word\x14", KEY)?;
		pty.wait_screen_contains(" lines)?", TIMEOUT)?;
		pty_support::wait_blocked(pty.pid());
		pty.type_keys("y", KEY)?;
		pty.wait_screen_contains("word60", TIMEOUT)
	});
}

/// A key bound on its own and as the start of longer sequences runs once
/// `KEYTIMEOUT` passes with no other key, with no handler.
#[test]
fn keytimeout_with_no_handler() {
	let rc = "w() { zle -M fired }\nzle -N w\nbindkey '^X' w\n";
	without_the_handler(rc, |pty| {
		pty.type_keys("echo x\x18", KEY)?;
		pty.wait_screen_contains("fired", TIMEOUT)
	});
}
