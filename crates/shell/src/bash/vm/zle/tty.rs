//! The terminal ZLE edits on (zsh's `SHTTY` and `shout`): its modes while
//! editing (zsh `zsetterm`, `settyinfo`), the display bytes waiting to be
//! written, its size and capabilities.
//!
//! SHTTY itself, and the shell's normal terminal modes (zsh `shttyinfo`),
//! belong to job control (`jobctl`), which opens the terminal at
//! interactive startup: ZLE borrows them. A `zpty` command edits on its
//! pty's slave instead, with modes of its own.

use std::{
	collections::VecDeque,
	task::{Context, Poll},
};

use bstr::BString;

use super::zle_mut;
use crate::bash::{
	event::WaitKey,
	fd::FdRef,
	term::{CtlChar, SetWhen, TermFlag, Termios},
	vm::{Cx, Kernel, Vproc, jobctl, proc::PendingWrite},
};

/// The descriptor number that stands for the editing terminal: in a
/// [`WaitKey::Write`] for its pending display bytes, and in a
/// [`PendingWrite`](crate::bash::vm::proc::PendingWrite) that keeps display
/// bytes in order behind the shell's own queued output
/// (`exec::flush_out`).
pub const FD: i32 = -1;

/// The editing terminal of a vproc's editor.
pub struct Tty {
	/// SHTTY as an engine file (reads are non-blocking polls).
	pub file:    FdRef,
	/// Where its normal modes (zsh `shttyinfo`) live.
	home:        Home,
	/// Display bytes not written yet (zsh's buffered `shout`).
	pub out:     Vec<u8>,
	/// The last chunk handed to the terminal's writer thread.
	mark:        Option<crate::bash::Mark>,
	/// zsh `eofchar`: the terminal's EOF character while editing.
	pub eofchar: Option<u8>,
	/// zsh `zsetterm` is in effect (the terminal is in ZLE's modes).
	pub raw:     bool,
	/// zsh `fetchttyinfo` (`zle -I`): read the normal modes from the
	/// terminal again before the next `zsetterm`.
	pub fetch:   bool,
	/// Columns, rows (zsh `zterm_columns`, `zterm_lines`).
	pub size:    (usize, usize),
	/// zsh's terminal capabilities for `$TERM` (`init_term`), and the
	/// `$TERM` they belong to.
	pub caps:
		Option<(bstr::BString, std::sync::Arc<crate::bash::vm::builtins::zsh_prompt::TermCaps>)>,
}

impl Clone for Tty {
	/// A subshell's copy: the same terminal, nothing pending.
	fn clone(&self) -> Self {
		Self {
			file:    self.file.clone(),
			home:    self.home.clone(),
			out:     Vec::new(),
			mark:    None,
			eofchar: self.eofchar,
			raw:     self.raw,
			fetch:   self.fetch,
			size:    self.size,
			caps:    self.caps.clone(),
		}
	}
}

/// Where a [`Tty`]'s normal modes (zsh `shttyinfo`) live.
#[derive(Clone)]
enum Home {
	/// The shell's terminal: job control keeps its modes
	/// ([`jobctl::shell_modes`]).
	Shell,
	/// A `zpty` command's terminal, whose modes zsh's zpty child reads when
	/// it makes the slave its SHTTY (`init_io`); `None` when they could not
	/// be read.
	Session(Option<Termios>),
}

impl Tty {
	/// Give `vp`'s editor its terminal unless it has one: in a `zpty`
	/// command's session the pty's slave, else job control's SHTTY; none
	/// without either (not interactive on a terminal: no line editor).
	pub fn attach(k: &mut Kernel, cx: &mut Cx<'_>, vp: &mut Vproc) {
		if zle_mut(k, cx, vp).tty.is_some() {
			return;
		}
		let tty = Self::open(k, cx, vp);
		zle_mut(k, cx, vp).tty = tty;
	}

	/// The terminal [`Self::attach`] gives `vp`'s editor.
	fn open(k: &Kernel, cx: &mut Cx<'_>, vp: &Vproc) -> Option<Self> {
		let (file, home) = match jobctl::session_terminal(vp) {
			Some(file) => {
				let modes = match (file.os_handle(), cx.host.terminal()) {
					(Some(h), Some(term)) => term.attrs(h).ok(),
					_ => None,
				};
				(file, Home::Session(modes))
			},
			None => (jobctl::shtty_file(k)?, Home::Shell),
		};
		Some(Self { home, ..Self::on(file) })
	}

	/// The editing terminal on `file`, in no mode of the editor's yet: the
	/// shell's terminal, whose normal modes job control keeps.
	pub(super) const fn on(file: FdRef) -> Self {
		Self {
			file,
			home: Home::Shell,
			out: Vec::new(),
			mark: None,
			eofchar: None,
			raw: false,
			fetch: false,
			size: (80, 24),
			caps: None,
		}
	}

	/// zsh `zsetterm`: the shell's normal modes, sanitized (canonical
	/// input and echo on, `FLUSHO` off), become the saved modes; ZLE's
	/// modes are those without canonical input and echo, the quit,
	/// discard, suspend and literal-next characters disabled (start/stop
	/// too without `flowcontrol`), one byte at a time, CR and NL swapped
	/// on input (undone byte by byte when reading). After `zle -I`
	/// ([`Self::fetch`]) the normal modes are read from the terminal first,
	/// unless `ttyctl -f` froze them (`frozen`,
	/// [`crate::bash::vm::jobctl::tty_frozen`]).
	pub fn zsetterm(&mut self, k: &mut Kernel, cx: &mut Cx<'_>, flowcontrol: bool, frozen: bool) {
		let Some(h) = self.file.os_handle() else {
			return;
		};
		let Some(term) = cx.host.terminal() else {
			return;
		};
		if self.fetch {
			// MUTANT: zle -I reads the modes again even when frozen.
			let _ = frozen;
			if let Ok(now) = term.attrs(h) {
				self.set_modes(k, now);
			}
			self.fetch = false;
		}
		let Some(mut sh) = self.modes(k).cloned() else {
			return;
		};
		sh.set(TermFlag::Icanon, true);
		sh.set(TermFlag::Echo, true);
		sh.set(TermFlag::Flusho, false);
		self.set_modes(k, sh.clone());
		let mut ti = sh;
		if !flowcontrol {
			ti.set(TermFlag::Ixon, false);
		}
		ti.set(TermFlag::Icanon, false);
		ti.set(TermFlag::Echo, false);
		ti.set(TermFlag::Flusho, false);
		ti.set(TermFlag::Onlcr, true);
		for c in [
			CtlChar::Quit,
			CtlChar::Discard,
			CtlChar::Susp,
			CtlChar::Dsusp,
			CtlChar::Swtc,
			CtlChar::Lnext,
		] {
			ti.set_char(c, None);
		}
		if !flowcontrol {
			ti.set_char(CtlChar::Start, None);
			ti.set_char(CtlChar::Stop, None);
		}
		self.eofchar = ti.char(CtlChar::Eof);
		ti.min = 1;
		ti.time = 0;
		ti.set(TermFlag::Inlcr, true);
		ti.set(TermFlag::Icrnl, true);
		if term.set_attrs(h, &ti, SetWhen::Drain).is_ok() {
			self.raw = true;
		}
	}

	/// zsh `settyinfo(&shttyinfo)`: back to the shell's normal modes.
	pub fn settyinfo(&mut self, k: &Kernel, cx: &mut Cx<'_>) {
		let Some(h) = self.file.os_handle() else {
			return;
		};
		let (Some(term), Some(sh)) = (cx.host.terminal(), self.modes(k)) else {
			return;
		};
		let _ = term.set_attrs(h, sh, SetWhen::Drain);
		self.raw = false;
	}

	/// The terminal's normal modes (zsh `shttyinfo`).
	const fn modes<'a>(&'a self, k: &'a Kernel) -> Option<&'a Termios> {
		match &self.home {
			Home::Shell => jobctl::shell_modes(k),
			Home::Session(modes) => modes.as_ref(),
		}
	}

	/// Replace the terminal's normal modes (zsh `gettyinfo(&shttyinfo)`).
	fn set_modes(&mut self, k: &mut Kernel, modes: Termios) {
		match &mut self.home {
			Home::Shell => jobctl::set_shell_modes(k, modes),
			Home::Session(own) => *own = Some(modes),
		}
	}

	/// The terminal's size, read again (zsh `adjustwinsize`); `None`
	/// when it cannot be read.
	pub fn read_size(&self, cx: &mut Cx<'_>) -> Option<(usize, usize)> {
		let h = self.file.os_handle()?;
		let info = cx.host.terminal()?.size(h).ok()?;
		Some((usize::from(info.cols), usize::from(info.rows)))
	}

	/// Display bytes are not out yet: queued, or taken by the terminal's
	/// writer thread and not settled ([`Self::flush`]).
	pub const fn pending(&self) -> bool {
		!self.out.is_empty() || self.mark.is_some()
	}

	/// Queue display bytes.
	pub fn put(&mut self, bytes: &[u8]) {
		self.out.extend_from_slice(bytes);
	}

	/// Write and settle queued display bytes before the editor proceeds.
	/// A write error drops the bytes, as zsh does.
	pub fn flush(&mut self, k: &Kernel) -> Option<WaitKey> {
		let mut tcx = Context::from_waker(&k.waker);
		let mut off = 0;
		loop {
			if let Some(mark) = &self.mark {
				let Poll::Ready(settled) = self
					.file
					.poll_settle_marked(&mut tcx, std::slice::from_ref(mark))
				else {
					self.out.drain(..off);
					return Some(WaitKey::Write { fd: FD });
				};
				self.mark = None;
				if settled.is_err() {
					self.out.clear();
					return None;
				}
			}
			if off == self.out.len() {
				self.out.clear();
				return self
					.file
					.poll_settle(&mut tcx)
					.is_pending()
					.then_some(WaitKey::Write { fd: FD });
			}
			match self.file.poll_write_marked(&mut tcx, &self.out[off..]) {
				Poll::Ready(Ok((n, mark))) if n > 0 => {
					off += n;
					self.mark = mark;
				},
				Poll::Ready(_) => {
					self.out.clear();
					return None;
				},
				Poll::Pending => {
					self.out.drain(..off);
					return Some(WaitKey::Write { fd: FD });
				},
			}
		}
	}

	/// Flush where shell code runs next. Bytes still going out hold the
	/// next op, as zsh's blocking `fflush(shout)` does; an external writes
	/// to the terminal itself and must not overtake the display.
	pub fn flush_or_hold(&mut self, k: &Kernel, out: &mut VecDeque<PendingWrite>) {
		if self.flush(k).is_some() {
			hold(out);
		}
	}

	/// One byte typed, if one is there (`Ok(None)`: nothing yet, the
	/// engine's waker is registered); `Err` at end of file
	/// (`UnexpectedEof`) or on a read error. A key read
	/// ([`crate::bash::File::poll_read_key`]): it does not wait in the kernel
	/// for a key the terminal dropped for a `^C` since it was seen.
	pub fn read_byte(&self, k: &Kernel) -> std::io::Result<Option<u8>> {
		let mut tcx = Context::from_waker(&k.waker);
		let mut b = [0u8; 1];
		match self.file.poll_read_key(&mut tcx, &mut b) {
			Poll::Ready(Ok(1)) => Ok(Some(b[0])),
			Poll::Ready(Ok(_)) => Err(std::io::ErrorKind::UnexpectedEof.into()),
			Poll::Ready(Err(e)) => Err(e),
			Poll::Pending => Ok(None),
		}
	}

	/// zsh `noquery(0)` for `$PENDING`: input waiting on the terminal.
	/// The engine can tell only whether some is there, not how much: 1
	/// when there is, else 0. The editor may be waiting for a key on the
	/// terminal meanwhile: a Unix terminal's probe leaves its wake as it is,
	/// while the Windows console's still replaces it (its read wait keeps one
	/// waker and it does not override `File::read_ready`).
	pub fn pending_input(&self) -> usize {
		usize::from(self.file.read_ready())
	}
}

/// Hold the next op until terminal output is out. Queued output runs
/// before that op; an empty terminal entry makes an empty queue wait too.
pub fn hold(out: &mut VecDeque<PendingWrite>) {
	if out.is_empty() {
		out.push_back(PendingWrite::new(FD, BString::default()));
	}
}

/// Whether the queue has real output rather than only a terminal hold.
pub fn has_output(out: &VecDeque<PendingWrite>) -> bool {
	out.iter().any(|w| w.fd != FD || !w.bytes.is_empty())
}

#[cfg(all(test, unix))]
mod tests {
	use std::{
		io::Write,
		os::fd::OwnedFd,
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
		task::{Wake, Waker},
		time::Duration,
	};

	use super::*;
	use crate::sys::StdFile;

	#[derive(Default)]
	struct Flag(AtomicBool);

	impl Wake for Flag {
		fn wake(self: Arc<Self>) {
			self.0.store(true, Ordering::SeqCst);
		}
	}

	/// `$PENDING` probes the terminal while the editor waits for a key on
	/// it: the probe must leave the editor's wake in place, or the key typed
	/// next wakes nobody. A wake that never comes hangs the test until the
	/// runner's bound fails it.
	#[test]
	fn pending_input_keeps_the_editors_wait() {
		let (r, mut w) = std::io::pipe().unwrap();
		let file = std::fs::File::from(OwnedFd::from(r));
		let tty = Tty {
			file:    FdRef::from_file(Box::new(StdFile::new(file))),
			home:    Home::Shell,
			out:     Vec::new(),
			mark:    None,
			eofchar: None,
			raw:     false,
			fetch:   false,
			size:    (80, 24),
			caps:    None,
		};
		let editor = Arc::new(Flag::default());
		let waker = Waker::from(Arc::clone(&editor));
		let mut cx = Context::from_waker(&waker);
		let mut b = [0u8; 1];
		assert!(tty.file.poll_read(&mut cx, &mut b).is_pending(), "the editor waits");
		assert_eq!(tty.pending_input(), 0, "nothing typed");
		w.write_all(b"k").unwrap();
		while !editor.0.load(Ordering::SeqCst) {
			std::thread::sleep(Duration::from_millis(5));
		}
		assert_eq!(tty.pending_input(), 1, "a key typed");
	}
}
