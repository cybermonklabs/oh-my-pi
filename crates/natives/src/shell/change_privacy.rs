//! Privacy boundaries for host snapshots (not for filesystem access events).

use std::{
	collections::HashMap,
	ffi::{OsStr, OsString},
	io,
	ops::Deref,
	path::{Component, Path, PathBuf},
	sync::{Arc, LazyLock},
};

use napi_derive::napi;
#[cfg(not(target_os = "linux"))]
use omp_vfs::canonical_host_path;
use omp_vfs::change_path_by;

/// Host storage excluded from automatic shell and eval snapshots, including
/// relocated session files.
#[napi(object)]
#[derive(Default)]
pub struct FileChangePrivacy {
	/// Private state directories, except for strictly nested work roots.
	pub state_roots:   Vec<String>,
	/// Managed work directories which may live inside private state or a cache.
	pub work_roots:    Vec<String>,
	/// Always private, including descendants. Overrides a work root.
	pub private_paths: Vec<String>,
}

const FOLD: bool = cfg!(any(windows, target_os = "macos"));

fn named(value: &[u8], name: &[u8]) -> bool {
	value == name || FOLD && value.eq_ignore_ascii_case(name)
}

fn credential(name: &[u8]) -> bool {
	if name.get(..5).is_some_and(|s| named(s, b".env.")) {
		return ![b".env.example".as_slice(), b".env.sample", b".env.template", b".env.dist"]
			.contains(&name);
	}
	const NAMES: &[&[u8]] = &[
		b".env",
		b".envrc",
		b".netrc",
		b".npmrc",
		b".pypirc",
		b".pgpass",
		b".boto",
		b".s3cfg",
		b".dockercfg",
		b".git-credentials",
		b".htpasswd",
		b"htpasswd",
		b"credentials",
		b"credentials.json",
		b"client_secret.json",
		b"service-account.json",
		b"id_rsa",
		b"id_dsa",
		b"id_ecdsa",
		b"id_ed25519",
	];
	const SUFFIXES: &[&[u8]] = &[
		b".pem",
		b".key",
		b".p12",
		b".pfx",
		b".jks",
		b".keystore",
		b".bks",
		b".ppk",
		b".kdbx",
		b".gpg",
		b".pgp",
		b".asc",
		b".der",
		b".crt",
		b".cer",
		b".tfvars",
		b".tfvars.json",
		b".tfstate",
		b".tfstate.backup",
	];
	NAMES.iter().any(|s| named(name, s))
		|| SUFFIXES
			.iter()
			.any(|s| name.len() >= s.len() && name[name.len() - s.len()..].eq_ignore_ascii_case(s))
}

/// Shared credential basename policy for host change tracking and jfind.
#[cfg_attr(test, allow(dead_code, reason = "reached only from JavaScript, through napi"))]
#[napi]
pub fn is_credential_file_name(name: String) -> bool {
	credential(name.as_bytes())
}

fn builtin_private(path: &Path) -> bool {
	const PARTS: &[&[u8]] = &[
		b".git",
		b".jj",
		b".ssh",
		b".gnupg",
		b".aws",
		b".azure",
		b".kube",
		b"__pycache__",
		b"node_modules",
		b"site-packages",
		b"dist-packages",
	];
	const CONFIG: &[&[u8]] = &[
		b"gh",
		b"GitHub CLI",
		b"gcloud",
		b"glab-cli",
		b"GitLab CLI",
		b"gh-dash",
		b"op",
		b"1Password",
		b"git-credential-manager",
		b"rclone",
		b"hub",
		b"sops",
	];
	let mut parent: &[u8] = b"";
	for component in path.components() {
		let name = component.as_os_str().as_encoded_bytes();
		if credential(name)
			|| PARTS.iter().any(|s| named(name, s))
			|| named(parent, b".docker") && named(name, b"config.json")
			|| [b".config".as_slice(), b"Application Support", b"Roaming", b"Local"]
				.iter()
				.any(|s| named(parent, s))
				&& CONFIG.iter().any(|s| named(name, s))
			|| named(parent, b"Library") && named(name, b"Keychains")
			|| named(parent, b"Microsoft")
				&& [b"Credentials".as_slice(), b"Vault", b"Protect"]
					.iter()
					.any(|s| named(name, s))
			|| named(parent, b"Roaming") && named(name, b"gnupg")
		{
			return true;
		}
		parent = name;
	}
	false
}

fn component_eq(a: &OsStr, b: &OsStr) -> bool {
	a == b
		|| FOLD
			&& (a
				.as_encoded_bytes()
				.eq_ignore_ascii_case(b.as_encoded_bytes())
				|| !a.as_encoded_bytes().is_ascii()
					&& a
						.to_str()
						.zip(b.to_str())
						.is_some_and(|(a, b)| a.to_lowercase() == b.to_lowercase()))
}

fn within(path: &Path, root: &Path) -> bool {
	if !FOLD {
		return path.starts_with(root);
	}
	let mut path = path.components();
	root.components().all(|r| {
		path
			.next()
			.is_some_and(|p| component_eq(p.as_os_str(), r.as_os_str()))
	})
}

/// What a path's last component is, its parents followed.
#[derive(Clone)]
enum Entry {
	Link(PathBuf),
	/// Anything there that is no symlink.
	Plain,
	Missing,
}

/// Whether `path` ends in `/` or `/.`, which only a directory satisfies:
/// `realpath` fails with `ENOTDIR` on `file/`, and `components()` drops both.
#[cfg(target_os = "linux")]
fn names_dir(path: &Path) -> bool {
	let bytes = path.as_os_str().as_encoded_bytes();
	bytes.ends_with(b"/") || bytes.ends_with(b"/.")
}

/// The links and real paths read for one answer. The privacy list holds dozens
/// of paths below a few directories and is resolved before each command, so
/// each component is read once. Never keep one for a later answer: a link may
/// have been replaced since.
#[derive(Default)]
struct Links {
	entries: HashMap<PathBuf, Entry>,
	/// By spelling: `file/` fails where `file` does not.
	real:    HashMap<OsString, Option<PathBuf>>,
}

impl Links {
	fn entry(&mut self, path: &Path) -> Entry {
		if let Some(entry) = self.entries.get(path) {
			return entry.clone();
		}
		let entry = match std::fs::read_link(path) {
			Ok(target) => Entry::Link(target),
			// `EINVAL`: it is there, and no symlink.
			Err(err) if err.kind() == io::ErrorKind::InvalidInput => Entry::Plain,
			Err(_) => Entry::Missing,
		};
		self.entries.insert(path.to_owned(), entry.clone());
		entry
	}

	/// `canonical_host_path` of an absolute path, `None` where it fails.
	fn canonical(&mut self, path: &Path) -> Option<PathBuf> {
		if let Some(real) = self.real.get(path.as_os_str()) {
			return real.clone();
		}
		let real = self.resolve(path);
		self.real.insert(path.as_os_str().to_owned(), real.clone());
		real
	}

	#[cfg(not(target_os = "linux"))]
	fn resolve(&self, path: &Path) -> Option<PathBuf> {
		canonical_host_path(path).ok()
	}

	/// As `realpath(3)`: one component after the other, at most 40 links.
	#[cfg(target_os = "linux")]
	fn resolve(&mut self, path: &Path) -> Option<PathBuf> {
		let mut real = PathBuf::from("/");
		let mut rest = path.to_owned();
		let mut links = 0;
		let mut must_dir = names_dir(path);
		loop {
			let mut parts = rest.components();
			let step = match parts.next() {
				None => {
					let dir = !must_dir || std::fs::metadata(&real).is_ok_and(|m| m.is_dir());
					return dir.then_some(real);
				},
				Some(Component::RootDir) => {
					real = PathBuf::from("/");
					None
				},
				Some(Component::Normal(name)) => Some(real.join(name)),
				// `..` of a file fails, as it does for `realpath`.
				Some(Component::ParentDir) => Some(real.join("..")),
				Some(Component::CurDir | Component::Prefix(_)) => None,
			};
			let mut next = parts.as_path().to_owned();
			if let Some(step) = step {
				match self.entry(&step) {
					Entry::Missing => return None,
					Entry::Link(target) => {
						links += 1;
						if links > 40 {
							return None;
						}
						must_dir |= next.as_os_str().is_empty() && names_dir(&target);
						next = target.join(next);
					},
					Entry::Plain if step.ends_with("..") => {
						real.pop();
					},
					Entry::Plain => real = step,
				}
			}
			rest = next;
		}
	}

	fn change_path(&mut self, path: &Path) -> PathBuf {
		change_path_by(path, |dir| self.canonical(dir))
	}

	/// Check intermediate symlink spellings, not just the final realpath: a link
	/// can enter a private directory and leave it again through another link.
	fn aliases(
		&mut self,
		mut path: PathBuf,
		mut visit: impl FnMut(&mut Self, &Path) -> bool,
	) -> bool {
		for _ in 0..=40 {
			if !visit(self, &path) {
				return false;
			}
			let mut prefix = PathBuf::new();
			let mut parts = path.components();
			let mut next = None;
			while let Some(part) = parts.next() {
				if part == Component::ParentDir {
					prefix.pop();
					next = Some(prefix.join(parts.as_path()));
					break;
				}
				prefix.push(part);
				if let Component::Normal(_) = part
					&& let Entry::Link(link) = self.entry(&prefix)
				{
					prefix.pop();
					prefix.push(link);
					prefix.push(parts.as_path());
					next = Some(prefix);
					break;
				}
			}
			let Some(target) = next else {
				return true;
			};
			path = target;
		}
		false
	}

	fn root_aliases(&mut self, roots: Vec<String>) -> Vec<PathBuf> {
		let mut result = Vec::new();
		for root in roots.into_iter().filter(|s| !s.is_empty()) {
			let path = PathBuf::from(root);
			let Ok(path) = std::path::absolute(path) else {
				continue;
			};
			// If the leaf is missing, the first aliases visit already records
			// change_path(&path), including its nearest existing parent.
			if let Some(real) = self.canonical(&path) {
				result.push(real);
			}
			self.aliases(path, |links, p| {
				// A dangling link can still name a private destination. Resolve
				// the target's existing parents (and normalize verbatim drives).
				let real = links.change_path(p);
				if real != p {
					result.push(p.to_owned());
				}
				result.push(real);
				true
			});
		}
		result.sort_unstable();
		result.dedup();
		result
	}
}

#[derive(Default)]
pub(super) struct Privacy {
	private: Vec<PathBuf>,
	/// Each state root with its applicable (strictly contained) exceptions.
	state:   Vec<(PathBuf, Vec<usize>)>,
	work:    Vec<PathBuf>,
}

impl From<FileChangePrivacy> for Privacy {
	fn from(options: FileChangePrivacy) -> Self {
		let mut links = Links::default();
		let work = links.root_aliases(options.work_roots);
		Self {
			private: links.root_aliases(options.private_paths),
			state: links
				.root_aliases(options.state_roots)
				.into_iter()
				.map(|state| {
					let exceptions = work
						.iter()
						.enumerate()
						.filter_map(|(i, w)| (within(w, &state) && !within(&state, w)).then_some(i))
						.collect();
					(state, exceptions)
				})
				.collect(),
			work,
		}
	}
}

/// The [`Privacy`] of one run, resolved once. Resolving asks the system about
/// every directory the list names, which the JavaScript thread must not wait
/// for: a run awaits [`Self::resolved`] before its command begins, so a link
/// the command replaces still counts as it was.
#[derive(Clone)]
pub(super) struct RunPrivacy(Arc<LazyLock<Privacy, Box<dyn FnOnce() -> Privacy + Send>>>);

impl From<FileChangePrivacy> for RunPrivacy {
	fn from(options: FileChangePrivacy) -> Self {
		Self(Arc::new(LazyLock::new(Box::new(move || options.into()))))
	}
}

impl Default for RunPrivacy {
	fn default() -> Self {
		FileChangePrivacy::default().into()
	}
}

impl Deref for RunPrivacy {
	type Target = Privacy;

	fn deref(&self) -> &Privacy {
		&self.0
	}
}

impl RunPrivacy {
	/// Resolves on this thread, unless that is done.
	pub(super) fn resolve_now(&self) {
		LazyLock::force(&self.0);
	}

	/// Resolves on a worker thread. A panic there rejects the run before its
	/// command begins; any later question panics on the poisoned lock.
	pub(super) async fn resolved(self) -> napi::Result<()> {
		napi::bindgen_prelude::spawn_blocking(move || {
			crate::crash_handler::blocking_task_panic_scope(|| self.resolve_now());
		})
		.await
		.map_err(|err| napi::Error::from_reason(format!("Privacy list not resolved: {err}")))
	}
}

impl Privacy {
	fn permits(&self, path: &Path) -> bool {
		// Exclusions fold case conservatively. A grant requires a known
		// spelling of the work root: macOS also supports case-sensitive volumes.
		if builtin_private(path)
			|| self.private.iter().any(|r| within(path, r))
			|| self.state.iter().any(|(r, work)| {
				within(path, r) && !work.iter().any(|&i| path.starts_with(&self.work[i]))
			}) {
			return false;
		}
		// A managed checkout may itself live in a cache. Ignore cache
		// noise below it, never the configured checkout's own prefix.
		let mut cache_depth = None;
		for (i, c) in path.components().enumerate() {
			if named(c.as_os_str().as_encoded_bytes(), b".cache") {
				cache_depth = Some(i);
			}
		}
		cache_depth.is_none_or(|depth| {
			self
				.work
				.iter()
				.any(|r| path.starts_with(r) && depth < r.components().count())
		})
	}

	pub(super) fn public_subtrees(&self, path: &Path, visit: &mut dyn FnMut(&Path)) {
		if builtin_private(path)
			|| self.private.iter().any(|r| within(path, r))
			|| std::fs::symlink_metadata(path).is_ok_and(|m| m.is_symlink())
		{
			return;
		}
		let mut roots = Vec::<&Path>::new();
		for root in &self.work {
			if root.starts_with(path)
				&& !within(path, root)
				&& self.permits(root)
				&& !roots.iter().any(|r| within(root, r))
			{
				roots.retain(|r| !within(r, root));
				roots.push(root);
			}
		}
		for root in roots {
			visit(root);
		}
	}

	pub(super) fn resolve(&self, path: &Path) -> Option<PathBuf> {
		let absolute;
		let path = if path.is_absolute() {
			path
		} else {
			absolute = std::path::absolute(path).ok()?;
			&absolute
		};
		if !self.permits(path) {
			return None;
		}
		let mut links = Links::default();
		let real = links.change_path(path);
		if real != path
			&& (!self.permits(&real) || !links.aliases(path.to_owned(), |_, p| self.permits(p)))
		{
			return None;
		}
		// Leaf links are never regular-file snapshots. Reject here as well:
		// a splice may supply its own content without opening the file.
		if std::fs::symlink_metadata(&real).is_ok_and(|m| m.is_symlink()) {
			return None;
		}
		Some(real)
	}
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
	use std::os::unix::fs::symlink;

	use omp_vfs::{canonical_host_path, change_path};

	use super::*;

	#[test]
	fn kept_links_answer_as_the_system_does() {
		let temp = tempfile::tempdir().unwrap();
		let root = canonical_host_path(temp.path()).unwrap();
		std::fs::create_dir_all(root.join("dir/sub")).unwrap();
		std::fs::write(root.join("dir/file"), "").unwrap();
		for (target, link) in [
			("dir", "to-dir"),
			("../dir/sub", "dir/back"),
			("to-dir/file", "to-file"),
			("gone/below", "dangling"),
			("loop-b", "loop-a"),
			("loop-a", "loop-b"),
			("dir/file/..", "through-file"),
			("dir/sub/../..", "up"),
			("dir/file/", "slash-file"),
			("dir/sub/", "slash-dir"),
		] {
			symlink(target, root.join(link)).unwrap();
		}
		symlink(root.join("to-dir"), root.join("absolute")).unwrap();
		let mut chain = String::from("dir");
		for i in 0..42 {
			let link = format!("chain-{i}");
			symlink(&chain, root.join(&link)).unwrap();
			chain = link;
		}
		let mut links = Links::default();
		for path in [
			"dir/file",
			"dir/none/below",
			"dir/file/below",
			"to-dir/sub",
			"to-dir/back/x",
			"to-file",
			"dangling",
			"dangling/x",
			"loop-a",
			"loop-a/x",
			"through-file",
			"up/dir/file",
			"absolute/back/../file",
			"dir/../to-dir/none",
			"chain-38/file",
			"chain-39/file",
			"chain-40/file",
			"chain-41",
			"dir/file/",
			"dir/file/.",
			"dir/sub/",
			"slash-file",
			"slash-file/x",
			"slash-dir",
		] {
			let path = root.join(path);
			assert_eq!(links.canonical(&path), canonical_host_path(&path).ok(), "{path:?}");
			assert_eq!(links.change_path(&path), change_path(&path), "{path:?}");
		}
	}
}
