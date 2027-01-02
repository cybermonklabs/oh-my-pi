//! `cd`, `pwd`, `umask`.

use bstr::{BString, ByteSlice};

use super::{Ctx, Need, Opts, R, done, opts, zsh_args::Ops};
use crate::bash::{
	Platform,
	diag::{Diag, bformat, raw, zchar_meta},
	store::{Attrs, Key, KeyBuf, MiscKey, OptId, Record},
	vm::{
		locale,
		probe::{self, absolute_on, url_root_len, windows_prefix},
		proc::{Probe, ProbeResult},
		quote,
		state::{self, Level, Var},
	},
};

/// Whether `cd`/`pwd` work on the physical directory structure: the last
/// of `-L`/`-P`, else `set -P`.
fn physical(ctx: &mut Ctx<'_, '_>, o: &Opts<'_>) -> Result<bool, Need> {
	match o
		.flags
		.iter()
		.rev()
		.find(|(c, ..)| matches!(c, b'L' | b'P'))
	{
		Some(&(c, ..)) => Ok(c == b'P'),
		None => ctx.option(OptId::Physical),
	}
}

/// `dir` made absolute against `cwd` with `.` and `..` resolved textually
/// (`cd -L`) by `platform`'s rules. A URL path ([`url_root_len`]) keeps its
/// `scheme://` root, which `..` never climbs above. On Windows an MSYS drive
/// alias (`/c/x`) is the drive path it names, and a path with a drive or UNC
/// prefix (either one) keeps that root, in Windows' spelling.
pub fn logical(cwd: &[u8], dir: &[u8], platform: Platform) -> BString {
	let drive_path = (platform == Platform::Windows)
		.then(|| crate::bash::fs::msys_drive_path(dir))
		.flatten();
	let dir: &[u8] = drive_path.as_ref().map_or(dir, |d| d.as_slice());
	if platform == Platform::Windows
		&& url_root_len(dir).is_none()
		&& let Some(path) = windows_logical(cwd, dir)
	{
		return path;
	}
	let mut parts: Vec<&[u8]> = Vec::new();
	let full: Vec<u8>;
	let path = if dir.starts_with(b"/") || url_root_len(dir).is_some() {
		dir
	} else {
		full = [cwd, &b"/"[..], dir].concat();
		&full
	};
	let (root, path) = match url_root_len(path) {
		Some(len) => path.split_at(len),
		None => (&b"/"[..], path),
	};
	for part in path.split(|&c| c == b'/') {
		match part {
			b"" | b"." => {},
			b".." => {
				parts.pop();
			},
			p => parts.push(p),
		}
	}
	let mut out = BString::from(root);
	out.extend_from_slice(&bstr::join(b"/", parts));
	out
}

/// [`logical`] by Windows' rules on Windows: `None` when neither path has
/// a drive, UNC or verbatim prefix.
#[cfg(windows)]
fn windows_logical(cwd: &[u8], dir: &[u8]) -> Option<BString> {
	let prefixed =
		|p: &std::path::Path| matches!(p.components().next(), Some(std::path::Component::Prefix(_)));
	let (Ok(cwd), Ok(dir)) = (cwd.to_path(), dir.to_path()) else {
		return None;
	};
	if !prefixed(cwd) && !prefixed(dir) {
		return None;
	}
	let path = omp_vfs::absolute_path(cwd, dir);
	Some(
		omp_vfs::normalize_lexically(&path)
			.into_os_string()
			.into_encoded_bytes()
			.into(),
	)
}

/// [`logical`] by Windows' rules off Windows (a Windows engine on another
/// host), as Windows' own path functions give it there.
#[cfg(not(windows))]
fn windows_logical(cwd: &[u8], dir: &[u8]) -> Option<BString> {
	windows_lexical(cwd, dir)
}

/// The prefix a Windows path joins under, whether it is verbatim, and the
/// pieces joined after it, each with whether only `\` splits it.
#[cfg(any(not(windows), test))]
type Pieces<'a> = (&'a [u8], bool, Vec<(&'a [u8], bool)>);

/// What `omp_vfs::absolute_path` and `normalize_lexically` give on Windows
/// for `dir` under `cwd`, worked out on any host: `dir` with its own prefix
/// (`C:\x`, `\\srv\share`, `\\?\C:`; [`probe::windows_prefix`]) is the whole
/// path, but a drive-relative one (`C:`, `C:x`) joins onto `cwd` on the
/// same drive (else onto that drive's root); one with only a root (`\x`)
/// takes `cwd`'s prefix, any other is joined to `cwd`; then `.` and `..`
/// resolve textually under the prefix's root and `\` joins the components
/// after the prefix, which keeps its own spelling. A verbatim prefix
/// (`\\?\`) with no root and nothing after it stays bare. `None` when
/// neither path has a prefix.
#[cfg(any(not(windows), test))]
fn windows_lexical(cwd: &[u8], dir: &[u8]) -> Option<BString> {
	use probe::same_drive;
	let sep = |c: &u8| *c == b'/' || *c == b'\\';
	let rooted = dir.first().is_some_and(sep);
	// Each piece is split by its own path's rules: a verbatim one (`\\?\`)
	// at `\` only.
	let (prefix, verbatim, pieces): Pieces<'_> = match (windows_prefix(dir), windows_prefix(cwd)) {
		(Some((drive, false, rest)), Some((prefix, verbatim, cwd_rest)))
			if drive.len() == 2 && !rest.first().is_some_and(sep) && same_drive(drive, prefix) =>
		{
			(prefix, verbatim, vec![(cwd_rest, verbatim), (rest, false)])
		},
		(Some((prefix, verbatim, rest)), _) => (prefix, verbatim, vec![(rest, verbatim)]),
		(None, Some((prefix, verbatim, _))) if rooted => (prefix, verbatim, vec![(dir, false)]),
		(None, Some((prefix, verbatim, rest))) => {
			(prefix, verbatim, vec![(rest, verbatim), (dir, false)])
		},
		(None, None) => return None,
	};
	let splits = |piece_verbatim: bool| move |c: &u8| *c == b'\\' || (!piece_verbatim && *c == b'/');
	let root = !verbatim
		|| pieces
			.iter()
			.any(|&(piece, v)| piece.first().is_some_and(splits(v)));
	let mut parts: Vec<&[u8]> = Vec::new();
	for (piece, v) in pieces {
		for part in piece.split(splits(v)) {
			match part {
				b"" | b"." => {},
				b".." => {
					parts.pop();
				},
				p => parts.push(p),
			}
		}
	}
	let mut out = BString::from(prefix);
	if root || !parts.is_empty() {
		out.push(b'\\');
		out.extend_from_slice(&bstr::join(b"\\", parts));
	}
	Some(out)
}

/// `cd [-L|-P] [dir]`.
pub fn cd(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	let o = match opts(ctx, args, b"LPe@", b"", false) {
		Ok(o) => o,
		Err(st) => return done(st),
	};
	if o.rest.len() > 1 {
		// bash's `EX_USAGE`.
		ctx.diag(Diag::TooManyArgs { cmd: "cd".into() });
		return done(2);
	}
	let mut print = false;
	let target = match o.rest.first() {
		None => {
			let Some(home) = ctx.scalar(b"HOME")? else {
				ctx.usage("HOME not set");
				return done(1);
			};
			home
		},
		// bash 5.3: an empty operand names no directory (bash 5.2 took it as
		// the working directory, or failed `ENOENT` under `-P`).
		Some(d) if d.is_empty() => {
			ctx.usage("null directory");
			return done(1);
		},
		Some(d) if d.as_slice() == b"-" => {
			let Some(old) = ctx.scalar(b"OLDPWD")? else {
				ctx.usage("OLDPWD not set");
				return done(1);
			};
			print = true;
			old
		},
		Some(d) => d.clone(),
	};
	let cwd = ctx.vp.cwd.clone();
	let platform = probe::platform(ctx.k);
	let physical = physical(ctx, &o)?;
	// Physically, `..` is the parent of the directory a name resolves to,
	// so the name stays as written until `realpath` reads it (a URL path
	// keeps `cd -L`'s textual view: a provider has no symlinks to follow).
	let resolve = |p: &[u8]| {
		if physical && url_root_len(&cwd).is_none() && url_root_len(p).is_none() {
			absolute_on(&cwd, p, platform)
		} else {
			logical(&cwd, p, platform)
		}
	};
	let mut candidates = Vec::new();
	// A name with a Windows prefix (a drive, also `C:x`, a UNC share, a
	// verbatim or device path) or a root-relative one (`\x`) on a Windows
	// engine is no name to look up in `CDPATH`.
	let relative = !target.starts_with(b"/")
		&& !target.starts_with(b".")
		&& url_root_len(&target).is_none()
		&& !(platform == Platform::Windows
			&& (windows_prefix(&target).is_some() || target.starts_with(b"\\")));
	if relative && let Some(cdpath) = ctx.scalar(b"CDPATH")? {
		let sep = probe::path_separator(platform);
		for dir in cdpath.split(|&c| c == sep) {
			if dir.is_empty() {
				continue;
			}
			let mut p = BString::from(dir);
			p.push(b'/');
			p.extend_from_slice(&target);
			candidates.push((resolve(&p), true));
		}
	}
	candidates.push((resolve(&target), print));
	let mut last_err = None;
	for (dir, show) in candidates {
		match ctx.probe(Probe::Chdir { path: dir.clone() })? {
			ProbeResult::Bytes(Ok(_)) => {
				// `cd -P` takes the directory's real name; `-e` fails when
				// it cannot be read (the change stands). A name printed for
				// `cd -` or a `CDPATH` match stays as it was found.
				let shown = dir.clone();
				let mut status = 0;
				let dir = if !physical {
					dir
				} else if let ProbeResult::Path(Some(real)) =
					ctx.probe(Probe::RealPath { path: dir.clone() })?
				{
					real
				} else {
					status = i32::from(o.has(b'e'));
					logical(&cwd, &dir, platform)
				};
				// bash's `bindpwd`: OLDPWD, then PWD; a readonly one is
				// reported and fails the command, the directory changes.
				let old = ctx.scalar(b"PWD")?.unwrap_or_else(|| cwd.clone());
				for (name, value, default) in
					[(&b"OLDPWD"[..], old, Attrs::NONE), (&b"PWD"[..], dir.clone(), Attrs::EXPORT)]
				{
					// A declared-but-unset `readonly OLDPWD` counts too.
					let attrs = state::lookup_declared(&ctx.k.root, ctx.cx.store, ctx.vp, name)?
						.map_or(default, |v| v.attrs.without(Attrs::INVISIBLE));
					if attrs.contains(Attrs::READONLY) {
						ctx.diag(Diag::Readonly { name: name.into() });
						status = 1;
					} else {
						ctx.set_var(name, Some(Var::scalar(value, attrs)), Level::Dynamic);
					}
				}
				if ctx.vp.image.is_none() {
					ctx.k.root.set_misc(ctx.cx.store, MiscKey::Cwd, dir.clone());
				}
				ctx.vp.cwd = dir;
				if show {
					let mut line = shown.to_vec();
					line.push(b'\n');
					ctx.out(&line);
				}
				return done(status);
			},
			ProbeResult::Bytes(Err(msg)) => last_err = Some(msg),
			_ => {},
		}
	}
	let msg = last_err.unwrap_or_default();
	// bash prints the directory through `printable_filename`.
	let utf8 = locale::is_utf8(ctx.k, ctx.cx.store, ctx.vp);
	let name = quote::printable_filename(&target, utf8, false);
	ctx.usage(bformat!("{}: {}", raw(&name), raw(&msg)));
	done(1)
}

/// `pwd [-LP]`: the working directory, physical (symlinks resolved) with
/// `-P` or `set -P`.
pub fn pwd(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	let o = match opts(ctx, args, b"LP", b"", false) {
		Ok(o) => o,
		Err(st) => return done(st),
	};
	let mut line = if !physical(ctx, &o)? {
		ctx.vp.cwd.to_vec()
	} else if let ProbeResult::Path(Some(real)) =
		ctx.probe(Probe::RealPath { path: ctx.vp.cwd.clone() })?
	{
		real.to_vec()
	} else {
		// bash's `getcwd` failure, printed without the shell's prefix.
		ctx.out_fd(
			2,
			b"pwd: error retrieving current directory: getcwd: cannot access parent directories: \
			  No such file or directory\n",
		);
		return done(1);
	};
	line.push(b'\n');
	ctx.out(&line);
	done(0)
}

/// `umask [-p] [-S] [mode]` (octal modes).
pub fn umask(ctx: &mut Ctx<'_, '_>, args: &[BString]) -> R {
	let o = match opts(ctx, args, b"pS", b"", false) {
		Ok(o) => o,
		Err(st) => return done(st),
	};
	let cur = match ctx.record(Key::Misc(MiscKey::Umask))? {
		Some(Record::Misc(v)) => u32::from_str_radix(v.to_str().unwrap_or("22"), 8).unwrap_or(0o022),
		_ => 0o022,
	};
	let symbolic = |mask: u32| {
		let perm = |shift: u32| {
			let bits = ((!mask) >> shift) & 7;
			let mut s = String::new();
			for (b, c) in [(4, 'r'), (2, 'w'), (1, 'x')] {
				if bits & b != 0 {
					s.push(c);
				}
			}
			s
		};
		format!("u={},g={},o={}\n", perm(6), perm(3), perm(0))
	};
	let Some(m) = o.rest.first() else {
		let mut text = String::new();
		if o.has(b'p') {
			text.push_str(if o.has(b'S') { "umask -S " } else { "umask " });
		}
		let body = if o.has(b'S') {
			symbolic(cur)
		} else {
			format!("{cur:04o}\n")
		};
		text.push_str(&body);
		ctx.out(text.as_bytes());
		return done(0);
	};
	let mask = if m.first().is_some_and(u8::is_ascii_digit) {
		// bash `read_octal`: octal digits only, at most 07777.
		let v = std::str::from_utf8(m)
			.ok()
			.and_then(|s| u32::from_str_radix(s, 8).ok())
			.filter(|&v| v <= 0o7777 && m.iter().all(|c| (b'0'..=b'7').contains(c)));
		let Some(v) = v else {
			ctx.usage(bformat!("{}: octal number out of range", raw(&m)));
			return done(1);
		};
		v
	} else {
		match symbolic_mode(m, !cur & 0o777) {
			Ok(bits) => !bits & 0o777,
			Err(msg) => {
				ctx.usage(msg);
				return done(1);
			},
		}
	};
	ctx.store_record(KeyBuf::Misc(MiscKey::Umask), Some(Record::Misc(format!("{mask:04o}").into())));
	if o.has(b'S') {
		ctx.out(symbolic(mask).as_bytes());
	}
	done(0)
}

/// zsh `bin_umask`: `umask [-S] [mask]`, the mask octal or a subset of
/// chmod's symbolic form (`[ugoa]*[+-=][rwx]*`, comma separated). Without
/// a mask it prints the umask, as `-S` symbolically.
pub fn zsh_umask(ctx: &mut Ctx<'_, '_>, ops: &Ops, args: &[BString]) -> R {
	let mut um = match ctx.record(Key::Misc(MiscKey::Umask))? {
		Some(Record::Misc(v)) => u32::from_str_radix(v.to_str().unwrap_or("22"), 8).unwrap_or(0o022),
		_ => 0o022,
	} & 0o777;
	let Some(s) = args.first() else {
		let text = if ops.isset(b'S') {
			let mut text = String::new();
			for (i, who) in ['u', 'g', 'o'].into_iter().enumerate() {
				text.push(who);
				text.push('=');
				for what in ['r', 'w', 'x'] {
					if um & 0o400 == 0 {
						text.push(what);
					}
					um <<= 1;
				}
				text.push(if i < 2 { ',' } else { '\n' });
			}
			text
		} else if um & 0o700 != 0 {
			format!("0{um:03o}\n")
		} else {
			format!("{um:03o}\n")
		};
		ctx.out(text.as_bytes());
		return done(0);
	};
	if s.first().is_some_and(u8::is_ascii_digit) {
		// zsh `zstrtol(s, &s, 8)`, then nothing may follow.
		let digits = s.iter().take_while(|c| (b'0'..=b'7').contains(c)).count();
		if digits < s.len() {
			ctx.usage("bad umask");
			return done(1);
		}
		um = s
			.iter()
			.fold(0u32, |v, &c| v.wrapping_mul(8).wrapping_add(u32::from(c - b'0')));
	} else {
		let mut at = 0;
		loop {
			let mut who = 0;
			while let Some(&c) = s.get(at) {
				who |= match c {
					b'u' => 0o700,
					b'g' => 0o070,
					b'o' => 0o007,
					b'a' => 0o777,
					_ => break,
				};
				at += 1;
			}
			if who == 0 {
				who = 0o777;
			}
			// A NUL byte in the word is zsh's metafied Meta, not its end.
			let op = s.get(at).copied();
			let Some(op @ (b'+' | b'-' | b'=')) = op else {
				match op {
					None => ctx.usage("bad umask"),
					Some(c) => {
						ctx.usage_shown(format_args!("bad symbolic mode operator: {}", zchar_meta(c)));
					},
				}
				return done(1);
			};
			let mut mask = 0;
			at += 1;
			while let Some(&c) = s.get(at).filter(|&&c| c != b',') {
				mask |= who
					& match c {
						b'r' => 0o444,
						b'w' => 0o222,
						b'x' => 0o111,
						_ => {
							ctx.usage_shown(format_args!(
								"bad symbolic mode permission: {}",
								zchar_meta(c)
							));
							return done(1);
						},
					};
				at += 1;
			}
			match op {
				b'+' => um &= !mask,
				b'-' => um |= mask,
				_ => um = (um | who) & !mask,
			}
			if s.get(at) == Some(&b',') {
				at += 1;
			} else {
				break;
			}
		}
		if let Some(&c) = s.get(at) {
			ctx.usage_shown(format_args!("bad character in symbolic mode: {}", zchar_meta(c)));
			return done(1);
		}
	}
	ctx.store_record(
		KeyBuf::Misc(MiscKey::Umask),
		Some(Record::Misc(format!("{:04o}", um & 0o777).into())),
	);
	done(0)
}

/// bash `parse_symbolic_mode` over the permission bits `initial` (the
/// complement of the umask): `[ugoa]*[+-=][rwxXstugo]*`, comma separated;
/// the bash diagnostic on error.
fn symbolic_mode(mode: &[u8], initial: u32) -> Result<u32, BString> {
	const ALL: u32 = 0o777;
	let copy = |shift: u32| {
		let b = (initial >> shift) & 7;
		b * 0o111
	};
	let mut bits = initial;
	let mut at = 0;
	loop {
		let mut who = 0;
		while let Some(&c) = mode.get(at) {
			who |= match c {
				b'u' => 0o700,
				b'g' => 0o070,
				b'o' => 0o007,
				b'a' => ALL,
				_ => break,
			};
			at += 1;
		}
		if who == 0 {
			who = ALL;
		}
		loop {
			let op = mode.get(at).copied().unwrap_or(0);
			at += 1;
			if !matches!(op, b'+' | b'-' | b'=') {
				return Err(bformat!("`{}': invalid symbolic mode operator", raw(&[op])));
			}
			let mut perm = 0;
			while let Some(&c) = mode.get(at) {
				match c {
					b'u' => perm = copy(6),
					b'g' => perm = copy(3),
					b'o' => perm = copy(0),
					b'r' => perm |= 0o444,
					b'w' => perm |= 0o222,
					b'X' if initial & 0o111 == 0 => {},
					b'x' | b'X' => perm |= 0o111,
					// Set-id and sticky bits have no place in a umask.
					b's' | b't' => {},
					_ => break,
				}
				at += 1;
			}
			perm &= who;
			match op {
				b'+' => bits |= perm,
				b'-' => bits &= !perm,
				_ => bits = (bits & !who) | perm,
			}
			match mode.get(at) {
				None => return Ok(bits),
				Some(b',') => {
					at += 1;
					break;
				},
				Some(b'+' | b'-' | b'=') => {},
				Some(&c) => {
					return Err(bformat!("`{}': invalid symbolic mode character", raw(&[c])));
				},
			}
		}
	}
}

#[cfg(test)]
mod umask_tests {
	use super::symbolic_mode;

	// Goldens: bash 5.3.20 builtins8.sub, starting from umask 022 (bits
	// 0755): `umask u=r+w; umask -S` → u=rw,g=rx,o=rx, and so on.
	#[test]
	fn symbolic_modes_follow_bash() {
		let mask = |m: &str| !symbolic_mode(m.as_bytes(), 0o755).unwrap() & 0o777;
		assert_eq!(mask("u=r+w"), 0o122);
		assert_eq!(mask("u=r-w"), 0o322);
		// u=rwx,g=rwx,o=
		assert_eq!(mask("g+u,o+rwx-u"), 0o007);
		assert_eq!(mask("u=rwx,g=rwx,o=rx"), 0o002);
		// u=rwx,g=rx,o=rwx
		assert_eq!(mask("o=u"), 0o020);
		assert_eq!(mask("g+X"), 0o022);
		assert!(symbolic_mode(b"u=rwz", 0o755).is_err());
		assert!(symbolic_mode(b"q", 0o755).is_err());
	}
}

#[cfg(test)]
mod tests {
	use bstr::ByteSlice as _;

	use super::logical;
	use crate::bash::Platform::{self, Linux, Windows};

	#[test]
	fn logical_paths_resolve_dot_and_dotdot_textually() {
		assert_eq!(logical(b"/a/b", b"../c/./d", Linux), "/a/c/d");
		assert_eq!(logical(b"/a", b"/top/../y", Linux), "/y");
		assert_eq!(logical(b"/", b"..", Linux), "/");
		// Control: a drive name is no root off a Windows engine.
		assert_eq!(logical(b"/a", b"C:/x", Linux), "/a/C:/x");
	}

	/// Windows' answers, for the engine on any host: [`logical`] with
	/// Windows' own functions on Windows, [`super::windows_lexical`] off it,
	/// which the same table checks on every host.
	const WINDOWS_PATHS: [(&[u8], &[u8], &[u8]); 20] = [
		(br"C:\work\app", br"..\src\.\module", br"C:\work\src\module"),
		(br"C:\work\app", br"D:\other\..\target", br"D:\target"),
		(br"\\server\share\a", br"..\..\..\target", br"\\server\share\target"),
		(br"\\?\C:\work\a", br"..\target", br"\\?\C:\work\target"),
		(b"virtual://dir", br"C:\work", br"C:\work"),
		(b"virtual://dir", br"C:\work\..\target", br"C:\target"),
		(b"virtual://dir", br"\\server\share\a", br"\\server\share\a"),
		(br"C:\work", b"/d/other/../target", br"D:\target"),
		(b"/tmp/wd", b"C:/wd/./x/..", br"C:\wd"),
		(br"C:\work\app", b"/top", br"C:\top"),
		(br"C:\work", b"C:logs", br"C:\work\logs"),
		(br"c:\work\app", br"C:..\x", br"c:\work\x"),
		(br"C:\work", b"C:", br"C:\work"),
		(br"D:\work", b"C:logs", br"C:\logs"),
		(br"\\?\C:\work", b"a/b", br"\\?\C:\work\a\b"),
		(br"\\?\C:\work", br"\x/y", br"\\?\C:\x\y"),
		(br"\\?\C:\work", b"c:logs", br"\\?\C:\work\logs"),
		(br"\\?\UNC\srv\share\wd", b"child", br"\\?\UNC\srv\share\wd\child"),
		(b"/tmp/wd", b"//srv/share/a/../b", br"//srv/share\b"),
		(b"/tmp/wd", br"\\?\C:", br"\\?\C:"),
	];

	#[test]
	fn logical_windows_paths_preserve_drive_and_share_roots() {
		for (cwd, dir, want) in WINDOWS_PATHS {
			assert_eq!(logical(cwd, dir, Windows), want, "{:?} {:?}", cwd.as_bstr(), dir.as_bstr());
		}
	}

	/// The same answers worked out without Windows' functions (where the
	/// MSYS alias is already resolved, as [`logical`] does first).
	#[test]
	fn windows_lexical_gives_windows_answers_on_any_host() {
		for (cwd, dir, want) in WINDOWS_PATHS {
			let alias = crate::bash::fs::msys_drive_path(dir);
			let dir = alias.as_ref().map_or(dir, |d| d.as_slice());
			assert_eq!(
				super::windows_lexical(cwd, dir)
					.as_deref()
					.map(Vec::as_slice),
				Some(want),
				"{:?} {:?}",
				cwd.as_bstr(),
				dir.as_bstr()
			);
		}
		// Control: no prefix on either side is left to the POSIX rules.
		assert_eq!(super::windows_lexical(b"/tmp", b"x"), None);
	}

	#[test]
	fn logical_url_paths_keep_their_root() {
		for platform in [Linux, Platform::Windows] {
			assert_eq!(logical(b"/home", b"virtual://dir", platform), "virtual://dir");
			assert_eq!(logical(b"virtual://dir", b"sub/./x", platform), "virtual://dir/sub/x");
			assert_eq!(logical(b"virtual://dir", b"../../up", platform), "virtual://up");
			assert_eq!(logical(b"virtual://", b"..", platform), "virtual://");
			assert_eq!(logical(b"virtual://dir", b"/tmp", platform), "/tmp");
		}
	}
}
