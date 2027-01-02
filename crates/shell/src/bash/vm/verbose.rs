//! `set -v` (bash `echo_input_at_read`) and zsh's `VERBOSE`: the shell
//! writes its input to standard error as it reads it, so each line shows
//! before the commands it holds run (and before their `set -x` trace).
//!
//! bash echoes each line `shell_getc` reads (parse.y:2712), which is every
//! line of a script, a `-c` string, standard input, a `.` file, and of the
//! text of `eval` and of a trap action, and each here-document line
//! `make_here_document` reads (`make_cmd.c:584`). zsh echoes each line
//! `inputline` reads (input.c:436), from a script, standard input or a `.`
//! file, and a string `execstring` runs whole (exec.c:1181: the `-c` string
//! and `zregexparse` code). zsh parses `eval` text and trap actions without
//! either, so it echoes neither.
//!
//! Here the parser reads a whole command from text it already holds; once
//! it has one, the lines it read to get it are echoed
//! ([`super::exec::next_command`]).

use super::{
	proc::{CodeKind, EchoSave, Frame, FrameKind, PendingWrite, ScriptKind, Vproc},
	state::{self, Root},
};
use crate::bash::{
	ids::Dialect,
	store::{KeyBuf, OptId, Record, StateStore, StoreError},
	syntax::{EchoMark, Features, NO_ALIASES, Parser},
};

/// Whether the shell echoes its input: zsh's `VERBOSE`; bash's
/// `echo_input_at_read`, which is `set -v` except where a `${ }` or a trap
/// action left the two apart ([`super::proc::VprocRare::echo`]).
pub fn on(root: &mut Root, store: &mut dyn StateStore, vp: &Vproc) -> bool {
	let verbose = state::option(root, store, vp, OptId::Verbose).unwrap_or(false);
	match vp.mode.dialect() {
		Dialect::Bash => vp.echo().unwrap_or(verbose),
		Dialect::Zsh => verbose,
	}
}

/// Sets the `set -v` flag to `verbose` and bash's echo to `echo`. bash's
/// `change_flag` sets both; a `${ }` saves only the flag and puts it back
/// as it ends (subst.c:7010), a trap action saves only the echo
/// (`save_parser_state`, trap.c:1162). So the first change under each such
/// frame keeps the state it started with for its end ([`popped`]). Writes
/// no option variable: the caller syncs them when this returns true (the
/// flag changed).
///
/// # Errors
/// [`StoreError`] when the option cannot be read.
pub fn set(
	root: &mut Root,
	store: &mut dyn StateStore,
	vp: &mut Vproc,
	verbose: bool,
	echo: bool,
) -> Result<bool, StoreError> {
	let was = state::option(root, store, vp, OptId::Verbose)?;
	let echoed = vp.echo().unwrap_or(was);
	if (was, echoed) == (verbose, echo) {
		return Ok(false);
	}
	if vp.mode.dialect() == Dialect::Bash {
		keep(vp, was, echoed);
	}
	if was != verbose {
		let rec = Some(Record::Opt(verbose));
		state::store_record(root, store, vp, KeyBuf::Opt(OptId::Verbose), rec);
	}
	vp.set_echo((echo != verbose).then_some(echo));
	Ok(was != verbose)
}

/// bash's `change_flag ('v', FLAG_OFF)` for a `${ }` body and the child of
/// a command or process substitution: the flag and the echo off, `$-` and
/// `SHELLOPTS` synced. A store failure is kept on `root`.
pub fn off(root: &mut Root, store: &mut dyn StateStore, vp: &mut Vproc) {
	let res = set(root, store, vp, false, false).and_then(|changed| {
		if changed {
			state::sync_option_vars(root, store, vp)
		} else {
			Ok(())
		}
	});
	if let Err(err) = res {
		root.fail(err);
	}
}

/// Whether frame kind `kind` saves the echo state for its end: a `${ }`
/// or a trap action.
const fn saves(kind: &FrameKind) -> bool {
	matches!(kind, FrameKind::NoFork | FrameKind::Script { what: ScriptKind::Trap { .. }, .. })
}

/// Keep `verbose` and `echo` for each saving frame on `vp`'s stack that
/// has no saved state yet: the state has not changed since it started.
fn keep(vp: &mut Vproc, verbose: bool, echo: bool) {
	let depth = vp.frames.len() as u32;
	if let Some(rare) = vp.rare.as_deref_mut() {
		rare.echo_saves.retain(|s| s.frame < depth);
	}
	let from = vp
		.rare()
		.echo_saves
		.last()
		.map_or(0, |s| s.frame as usize + 1);
	let new: Vec<EchoSave> = (from..vp.frames.len())
		.filter(|&i| saves(&vp.frames[i].kind))
		.map(|i| EchoSave { frame: i as u32, verbose, echo })
		.collect();
	if !new.is_empty() {
		vp.rare_mut().echo_saves.extend(new);
	}
}

/// After frame `kind` is popped from `vp`: a `${ }` puts back the `set -v`
/// flag it started with and keeps the echo as it is now (bash restores
/// `verbose_flag` alone, so a body that leaves the echo off leaves it off
/// after); a trap action puts back the echo and keeps the flag. After the
/// commands of `fc` the echo follows the flag again (fc.def:174).
pub fn popped(root: &mut Root, store: &mut dyn StateStore, vp: &mut Vproc, kind: &FrameKind) {
	let fc = matches!(kind, FrameKind::Script { aux: Some(a), .. } if a.fc_edit);
	let at = vp.frames.len() as u32;
	let mut saved = None;
	if let Some(rare) = vp.rare.as_deref_mut() {
		while let Some(&s) = rare.echo_saves.last()
			&& s.frame >= at
		{
			rare.echo_saves.pop();
			if s.frame == at {
				saved = Some(s);
			}
		}
	}
	if saved.is_none() && !fc {
		return;
	}
	let res = state::option(root, store, vp, OptId::Verbose).and_then(|verbose| {
		let echo = vp.echo().unwrap_or(verbose);
		let (verbose, echo) = match (kind, saved) {
			(_, None) => (verbose, verbose),
			(FrameKind::NoFork, Some(saved)) => (saved.verbose, if true { saved.verbose } else { echo }),
			(_, Some(saved)) => (verbose, saved.echo),
		};
		if set(root, store, vp, verbose, echo)? {
			state::sync_option_vars(root, store, vp)?;
		}
		Ok(())
	});
	if let Err(err) = res {
		root.fail(err);
	}
}

/// bash's `fc` after the editor: the script frame on top of `vp` runs the
/// edited commands, echoed as they are read whether or not `set -v` is on
/// (fc.def:539); [`popped`] puts the echo back to the flag.
pub fn fc_edit(root: &mut Root, store: &mut dyn StateStore, vp: &mut Vproc) {
	if let Some(Frame { kind: FrameKind::Script { aux, .. }, .. }) = vp.frames.last_mut() {
		aux.get_or_insert_with(Box::default).fc_edit = true;
	}
	let res = state::option(root, store, vp, OptId::Verbose)
		.and_then(|verbose| set(root, store, vp, verbose, true));
	if let Err(err) = res {
		root.fail(err);
	}
}

/// A bash DEBUG trap action just pushed on `vp`: under the commands of
/// `fc` it runs with the echo off (`suppress_debug_trap_verbose`,
/// trap.c:1285), and its end puts the echo back ([`popped`]).
pub fn debug_trap(root: &mut Root, store: &mut dyn StateStore, vp: &mut Vproc) {
	let under_fc = vp
		.frames
		.iter()
		.any(|f| matches!(&f.kind, FrameKind::Script { aux: Some(a), .. } if a.fc_edit));
	if !under_fc {
		return;
	}
	let res = state::option(root, store, vp, OptId::Verbose)
		.and_then(|verbose| set(root, store, vp, verbose, false));
	if let Err(err) = res {
		root.fail(err);
	}
}

/// How the text of a script frame is echoed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Echo {
	/// Not read as input.
	None,
	/// A line at a time, as the parser reads the lines.
	Lines,
	/// The whole text at once, before it is parsed, with a newline after it
	/// (zsh `execstring`).
	Whole,
}

/// How the top script frame of `vp` echoes its text; `c_string`: the run
/// is a `-c` string.
pub fn echoes(vp: &Vproc, c_string: bool) -> Echo {
	let Some(Frame { kind: FrameKind::Script { what, aux, .. }, .. }) = vp.frames.last() else {
		return Echo::None;
	};
	// A command a builtin built (`jobs -x`): bash runs it with
	// `execute_command`, reading no line.
	if aux.as_ref().is_some_and(|a| a.no_line) {
		return Echo::None;
	}
	// A host callout's subshell stands for the program the callout runs.
	if matches!(what, ScriptKind::Run) && vp.runs.front().is_some_and(|r| r.callout) {
		return Echo::None;
	}
	match (vp.mode.dialect(), what) {
		(Dialect::Bash, ScriptKind::Hook | ScriptKind::Code(_)) => Echo::None,
		(Dialect::Bash, _) => Echo::Lines,
		(Dialect::Zsh, ScriptKind::Run) if c_string => Echo::Whole,
		(Dialect::Zsh, ScriptKind::Run | ScriptKind::Source) => Echo::Lines,
		(Dialect::Zsh, ScriptKind::Code(CodeKind::RegexGuard | CodeKind::RegexAction)) => Echo::Whole,
		(Dialect::Zsh, _) => Echo::None,
	}
}

/// What bash (`bash`) or zsh echoes for the lines of `src` a parser read
/// moving from `from` to `to`: each line that starts in `from..to` (a line
/// `from` falls inside was read with the command before). bash ends each
/// line with a newline; zsh writes a last line without one as it is. bash
/// prints the stretches `marks` names apart: a here-document as
/// `make_here_document` read it, and no line that starts inside a command
/// substitution.
pub fn lines(src: &[u8], from: usize, to: usize, marks: &[EchoMark], bash: bool) -> Vec<u8> {
	let to = to.min(src.len());
	let mut out = Vec::new();
	let mut s = from.min(src.len());
	if s > 0 && src[s - 1] != b'\n' {
		match src[s..].iter().position(|&c| c == b'\n') {
			Some(i) => s += i + 1,
			None => return out,
		}
	}
	while s < to {
		let doc = marks.iter().find_map(|m| match *m {
			EchoMark::Doc { lo, hi, unquoted, .. } if lo as usize <= s && s < hi as usize => {
				Some((hi as usize, unquoted))
			},
			_ => None,
		});
		if let Some((hi, unquoted)) = doc {
			let hi = hi.min(src.len());
			doc_lines(&src[s..hi], unquoted, &mut out);
			s = hi;
			continue;
		}
		let end = src[s..]
			.iter()
			.position(|&c| c == b'\n')
			.map_or(src.len(), |i| s + i);
		let quiet = marks
			.iter()
			.any(|m| matches!(*m, EchoMark::Quiet { lo, hi } if (lo as usize) < s && s < hi as usize));
		if !quiet {
			out.extend_from_slice(&src[s..end]);
			if end < src.len() || bash {
				out.push(b'\n');
			}
		}
		s = end + 1;
	}
	out
}

/// The lines of here-document text `text` as bash's `read_a_line` returns
/// them (each with its newline; NUL bytes dropped), `\`-newline pairs
/// removed when the delimiter is unquoted.
fn doc_lines(text: &[u8], unquoted: bool, out: &mut Vec<u8>) {
	let mut open = false;
	let mut i = 0;
	while i < text.len() {
		let c = text[i];
		i += 1;
		match c {
			0 => continue,
			b'\\' if unquoted => match text.get(i) {
				Some(b'\n') => {
					i += 1;
					continue;
				},
				// The backslash and the byte it quotes, as they are.
				Some(&d) => {
					out.push(c);
					out.push(d);
					i += 1;
					open = true;
					continue;
				},
				None => out.push(c),
			},
			_ => out.push(c),
		}
		open = c != b'\n';
	}
	if open {
		out.push(b'\n');
	}
}

/// What bash echoes as it parses the text `text` of a `$( )` or `${ }`
/// again to expand it (`xparse_dolparen`, with `shell_eof_token` set): no
/// line of it, but each here-document in it as `make_here_document` reads
/// the text bash printed for it, its stored text then its delimiter line.
pub fn reread(text: &[u8], feat: Features) -> Vec<u8> {
	// `${| …;}` text starts with its `|`.
	let text = text.strip_prefix(b"|").unwrap_or(text);
	let mut p = Parser::new(text, feat, NO_ALIASES).keeping_docs();
	while let Some(Ok(_)) = p.next_command() {}
	let mut out = Vec::new();
	for (body, delim) in p.kept_docs() {
		out.extend_from_slice(body);
		out.extend_from_slice(delim);
		out.push(b'\n');
	}
	out
}

/// Queue `bytes` for the shell's standard error, where the echo goes.
pub fn write(vp: &mut Vproc, bytes: Vec<u8>) {
	if !bytes.is_empty() {
		vp.out.push_back(PendingWrite::new(2, bytes.into()));
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn bash(src: &str, from: usize, to: usize, marks: &[EchoMark]) -> String {
		String::from_utf8(lines(src.as_bytes(), from, to, marks, true)).unwrap()
	}

	#[test]
	fn lines_started_in_the_stretch_are_echoed_whole() {
		assert_eq!(bash("echo a; echo b\necho c\n", 0, 15, &[]), "echo a; echo b\n");
		// The line `from` falls inside was echoed with the command before.
		assert_eq!(bash("echo a; echo b\necho c\n", 8, 21, &[]), "echo c\n");
		// bash ends an unterminated last line with a newline; zsh does not.
		assert_eq!(bash("echo a", 0, 6, &[]), "echo a\n");
		assert_eq!(lines(b"echo a", 0, 6, &[], false), b"echo a");
		// An empty line that ends the input is no line.
		assert_eq!(bash("echo a\n", 0, 7, &[]), "echo a\n");
		assert_eq!(bash("echo a\n\n", 7, 8, &[]), "\n");
	}

	#[test]
	fn marks_quiet_a_substitution_and_keep_a_here_document() {
		let src = "x=$(cat <<E\nb \\\nc\nE\n)\necho $x\n";
		let marks = [EchoMark::Quiet { lo: 2, hi: 21 }, EchoMark::Doc {
			lo:       12,
			hi:       20,
			unquoted: true,
			strip:    false,
		}];
		assert_eq!(bash(src, 0, 22, &marks), "x=$(cat <<E\nb c\nE\n");
		let quoted = [EchoMark::Doc { lo: 12, hi: 20, unquoted: false, strip: false }];
		assert_eq!(bash(src, 0, 20, &quoted), "x=$(cat <<E\nb \\\nc\nE\n");
	}
}
