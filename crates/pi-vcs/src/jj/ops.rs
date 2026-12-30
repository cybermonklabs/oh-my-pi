//! jj-lib-backed operations on [`JjWorkspace`](super::JjWorkspace):
//! working-copy label, status summary, and git-format diffs.

use std::{
	collections::{BTreeMap, BTreeSet, BinaryHeap},
	ffi::OsString,
	future::Future,
	path::{Path, PathBuf},
	pin::Pin,
	sync::Arc,
};

use futures::TryStreamExt as _;
use jj_lib::{
	backend::{CommitId, MergedTreeValue},
	commit::Commit,
	config::{ConfigLayer, ConfigSource, StackedConfig},
	conflicts::{ConflictMarkerStyle, ConflictMaterializeOptions, materialize_tree_value},
	copies::CopyRecords,
	default_backend_factories::{default_backend_factories, default_working_copy_factories},
	diff_presentation::{
		LineCompareMode,
		unified::{DiffLineType, GitDiffPart, git_diff_part, unified_diff_hunks},
	},
	gitignore::GitIgnoreFile,
	matchers::{EverythingMatcher, NothingMatcher},
	merge::Diff,
	merged_tree::MergedTree,
	object_id::{HexPrefix, ObjectId as _, PrefixResolution},
	repo::{ReadonlyRepo, Repo},
	repo_path::{RepoPath, RepoPathBuf},
	settings::UserSettings,
	working_copy::{SnapshotOptions, SnapshotStats, UntrackedReason, WorkingCopyFreshness},
	workspace::Workspace,
};

use super::JjWorkspace;
use crate::{
	error::{Error, Result},
	types::{
		CommitAuthor, CommitDetails, NumstatEntry, SkipReason, SkippedPath, Snapshotted,
		StatusOptions, StatusSummary, UntrackedMode,
	},
};

const DIFF_CONTEXT: usize = 3;

#[derive(Debug)]
struct TreeChange {
	before_path:    RepoPathBuf,
	after_path:     RepoPathBuf,
	before:         MergedTreeValue,
	after:          MergedTreeValue,
	copy_operation: Option<&'static str>,
}

impl JjWorkspace {
	/// Return the nearest local bookmark, or the shortest unique working-copy
	/// change ID.
	pub fn working_copy_label(&self) -> Result<Option<String>> {
		self.with_current_repo("jj log", |workspace, repo| {
			Box::pin(async move {
				let Some(wc_id) = repo
					.view()
					.get_wc_commit_id(workspace.workspace_name())
					.cloned()
				else {
					return Ok(None);
				};
				let wc_commit = repo
					.store()
					.get_commit_async(&wc_id)
					.await
					.map_err(|err| Error::backend("jj log", err))?;

				let wc_bookmarks = local_bookmarks_for_commit(repo.as_ref(), &wc_id);
				if !wc_bookmarks.is_empty() {
					return Ok(Some(wc_bookmarks.join(" ")));
				}

				let mut candidates = BTreeSet::new();
				for (_, target) in repo.view().local_bookmarks() {
					for id in target.present_adds() {
						if repo
							.index()
							.is_ancestor(id, &wc_id)
							.await
							.map_err(|err| Error::backend("jj log", err))?
						{
							candidates.insert(id.clone());
						}
					}
				}
				let mut candidate_iter = candidates.iter();
				let heads = repo
					.index()
					.heads(&mut candidate_iter)
					.await
					.map_err(|err| Error::backend("jj log", err))?;
				let bookmark_group = heads
					.iter()
					.map(|id| local_bookmarks_for_commit(repo.as_ref(), id).join(" "))
					.find(|names| !names.is_empty());
				if let Some(names) = bookmark_group {
					return Ok(Some(names));
				}

				let prefix_len = repo
					.shortest_unique_change_id_prefix_len(wc_commit.change_id())
					.await
					.map_err(|err| Error::backend("jj log", err))?
					.max(8);
				let change_id = wc_commit.change_id().reverse_hex();
				Ok(Some(change_id[..prefix_len.min(change_id.len())].to_owned()))
			})
		})
	}

	/// Return the working-copy commit id, or `None` when the workspace has no
	/// working-copy commit.
	pub fn head_id(&self) -> Result<Option<String>> {
		self.with_current_repo("jj log", |workspace, repo| {
			Box::pin(async move {
				Ok(repo
					.view()
					.get_wc_commit_id(workspace.workspace_name())
					.map(|id| id.hex()))
			})
		})
	}

	/// Count the recorded changes in `@` relative to its merged parent tree,
	/// after a snapshot, as `jj status` takes one. A path the snapshot left
	/// out of `@` counts as untracked.
	pub fn status_summary(&self) -> Result<StatusSummary> {
		let summary = self.with_repo(true, "jj status", |workspace, repo| {
			Box::pin(async move {
				let Some((before, after, copies)) =
					working_copy_trees(workspace, repo.as_ref(), "jj status").await?
				else {
					return Ok(StatusSummary::default());
				};
				let changes = collect_changes(&before, &after, &copies, &[], "jj status")?;
				let mut summary = StatusSummary::default();
				for change in changes {
					if change.before.is_absent() {
						summary.untracked = summary.untracked.saturating_add(1);
					} else {
						summary.unstaged = summary.unstaged.saturating_add(1);
					}
				}
				Ok(summary)
			})
		})?;
		let mut counts = summary.value;
		counts.untracked = counts
			.untracked
			.saturating_add(u32::try_from(summary.skipped.len()).unwrap_or(u32::MAX));
		Ok(counts)
	}

	/// Render `@` versus its merged parents in git porcelain-v1 form, after a
	/// snapshot, as `jj status` takes one. Each path the snapshot left out of
	/// `@` follows as `?? path`, as git shows an untracked file.
	pub fn status_porcelain(&self, options: &StatusOptions) -> Result<String> {
		let pathspecs = options.pathspecs.clone();
		let nul_terminated = options.nul_terminated;
		let status = self.with_repo(true, "jj status", {
			let pathspecs = pathspecs.clone();
			move |workspace, repo| {
				Box::pin(async move {
					let Some((before, after, copies)) =
						working_copy_trees(workspace, repo.as_ref(), "jj status").await?
					else {
						return Ok(String::new());
					};
					let changes = collect_changes(&before, &after, &copies, &pathspecs, "jj status")?;
					Ok(render_status_porcelain(&changes, nul_terminated))
				})
			}
		})?;
		let mut output = status.value;
		if options.untracked != UntrackedMode::No {
			for skipped in skipped_for(status.skipped, &pathspecs) {
				output.push_str("?? ");
				output.push_str(&skipped.path);
				output.push(if nul_terminated { '\0' } else { '\n' });
			}
		}
		Ok(output)
	}

	/// Render `@` versus its merged parents as a git-format patch, with the
	/// paths a snapshot left out of `@`.
	pub fn diff_text(&self, files: &[String], snapshot: bool) -> Result<Snapshotted<String>> {
		let selected = files.to_vec();
		let files = files.to_vec();
		let diff = self.with_repo(snapshot, "jj diff", move |workspace, repo| {
			Box::pin(async move {
				let Some((before, after, copies)) =
					working_copy_trees(workspace, repo.as_ref(), "jj diff").await?
				else {
					return Ok(String::new());
				};
				let changes = collect_changes(&before, &after, &copies, &files, "jj diff")?;
				render_git_diff(repo.as_ref(), &before, &after, changes).await
			})
		})?;
		Ok(Snapshotted { value: diff.value, skipped: skipped_for(diff.skipped, &selected) })
	}

	/// List target paths changed in `@` relative to its merged parents, with
	/// the paths a snapshot left out of `@`.
	pub fn changed_files(
		&self,
		files: &[String],
		snapshot: bool,
	) -> Result<Snapshotted<Vec<String>>> {
		let selected = files.to_vec();
		let files = files.to_vec();
		let changed = self.with_repo(snapshot, "jj diff", move |workspace, repo| {
			Box::pin(async move {
				let Some((before, after, copies)) =
					working_copy_trees(workspace, repo.as_ref(), "jj diff").await?
				else {
					return Ok(Vec::new());
				};
				Ok(collect_changes(&before, &after, &copies, &files, "jj diff")?
					.into_iter()
					.map(|change| change.after_path.as_internal_file_string().to_owned())
					.collect())
			})
		})?;
		Ok(Snapshotted { value: changed.value, skipped: skipped_for(changed.skipped, &selected) })
	}

	/// Return per-file line counts for `@` relative to its merged parents,
	/// after a snapshot, with the paths it left out of `@`.
	pub fn numstat(&self, files: &[String]) -> Result<Snapshotted<Vec<NumstatEntry>>> {
		let selected = files.to_vec();
		let files = files.to_vec();
		let counts = self.with_repo(true, "jj diff", move |workspace, repo| {
			Box::pin(async move {
				let Some((before, after, copies)) =
					working_copy_trees(workspace, repo.as_ref(), "jj diff").await?
				else {
					return Ok(Vec::new());
				};
				let changes = collect_changes(&before, &after, &copies, &files, "jj diff")?;
				render_numstat(repo.as_ref(), &before, &after, changes).await
			})
		})?;
		Ok(Snapshotted { value: counts.value, skipped: skipped_for(counts.skipped, &selected) })
	}

	/// Return recent commit subjects, newest first.
	pub fn log_subjects(&self, count: usize) -> Result<Vec<String>> {
		self.with_current_repo("jj log", |workspace, repo| {
			Box::pin(async move {
				Ok(walk_commits(workspace, repo.as_ref(), count, "jj log")
					.await?
					.into_iter()
					.map(|commit| commit_subject(&commit))
					.collect())
			})
		})
	}

	/// Return recent commits as `<change-id> <subject>` lines.
	pub fn log_onelines(&self, count: usize) -> Result<Vec<String>> {
		self.with_current_repo("jj log", |workspace, repo| {
			Box::pin(async move {
				let commits = walk_commits(workspace, repo.as_ref(), count, "jj log").await?;
				let mut lines = Vec::with_capacity(commits.len());
				for commit in commits {
					let prefix_len = repo
						.shortest_unique_change_id_prefix_len(commit.change_id())
						.await
						.map_err(|err| Error::backend("jj log", err))?
						.max(8);
					let change_id = commit.change_id().reverse_hex();
					let prefix = &change_id[..prefix_len.min(change_id.len())];
					lines.push(format!("{prefix} {}", commit_subject(&commit)));
				}
				Ok(lines)
			})
		})
	}

	/// Read commit identity, parents, author, date, and full message.
	pub fn commit_details(&self, rev: &str) -> Result<CommitDetails> {
		let rev = rev.to_owned();
		self.with_current_repo("jj show", move |workspace, repo| {
			Box::pin(async move {
				let commit_id = resolve_commit_id(workspace, repo.as_ref(), &rev)
					.await?
					.ok_or_else(|| Error::ObjectNotFound { spec: rev.clone() })?;
				let commit = repo
					.store()
					.get_commit_async(&commit_id)
					.await
					.map_err(|err| Error::backend("jj show", err))?;
				let root_id = repo.store().root_commit_id();
				let author = commit.author();
				let date = author
					.timestamp
					.to_datetime()
					.map_err(|err| Error::backend("jj show", err))?
					.to_rfc3339();
				let raw_message = commit.description();
				let message = raw_message
					.strip_suffix('\n')
					.unwrap_or(raw_message)
					.to_owned();
				Ok(CommitDetails {
					sha: commit.id().hex(),
					parents: commit
						.parent_ids()
						.iter()
						.filter(|id| *id != root_id)
						.map(|id| id.hex())
						.collect(),
					author: CommitAuthor {
						name:  author.name.clone(),
						email: author.email.clone(),
						date:  Some(date),
					},
					message,
				})
			})
		})
	}

	/// List paths tracked in `@`.
	///
	/// When `others` is true, list the paths a snapshot leaves out of `@`
	/// (a name that is not UTF-8, a new file over the size limit): jj
	/// snapshots every other non-ignored path into `@`, so these are its
	/// only untracked paths.
	pub fn ls_files(&self, others: bool) -> Result<Vec<String>> {
		if others {
			let snapshot =
				self.with_repo(true, "jj files", |_, _| Box::pin(async { Ok::<(), Error>(()) }))?;
			return Ok(snapshot
				.skipped
				.into_iter()
				.map(|skipped| skipped.path)
				.collect());
		}
		self.with_current_repo("jj files", |workspace, repo| {
			Box::pin(async move {
				let Some(wc_id) = repo.view().get_wc_commit_id(workspace.workspace_name()) else {
					return Ok(Vec::new());
				};
				let commit = repo
					.store()
					.get_commit_async(wc_id)
					.await
					.map_err(|err| Error::backend("jj files", err))?;
				Ok(tree_entries(&commit.tree(), "jj files")?
					.into_keys()
					.map(|path| path.as_internal_file_string().to_owned())
					.collect())
			})
		})
	}

	fn with_current_repo<T, F>(&self, context: &'static str, operation: F) -> Result<T>
	where
		F: for<'a> FnOnce(
			&'a Workspace,
			Arc<ReadonlyRepo>,
		) -> Pin<Box<dyn Future<Output = Result<T>> + 'a>>,
	{
		Ok(self.with_repo(false, context, operation)?.value)
	}

	/// Run `operation` on the repository at its head, after a snapshot of
	/// the working copy when `snapshot` is set, with the paths that snapshot
	/// left out of `@` (none without one).
	fn with_repo<T, F>(
		&self,
		snapshot: bool,
		context: &'static str,
		operation: F,
	) -> Result<Snapshotted<T>>
	where
		F: for<'a> FnOnce(
			&'a Workspace,
			Arc<ReadonlyRepo>,
		) -> Pin<Box<dyn Future<Output = Result<T>> + 'a>>,
	{
		let settings = user_settings().map_err(|err| Error::backend(context, err))?;
		let store_factories = default_backend_factories();
		let working_copy_factories = default_working_copy_factories();
		let mut workspace =
			Workspace::load(&settings, &self.root, &store_factories, &working_copy_factories)
				.map_err(|err| Error::backend(context, err))?;
		let runtime = tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.map_err(|err| Error::backend(context, err))?;
		runtime.block_on(async move {
			let mut repo = workspace
				.repo_loader()
				.load_at_head()
				.await
				.map_err(|err| Error::backend(context, err))?;
			let mut skipped = Vec::new();
			if snapshot {
				(repo, skipped) = snapshot_working_copy(&mut workspace, repo).await?;
			}
			let value = operation(&workspace, repo).await?;
			Ok(Snapshotted { value, skipped })
		})
	}
}
#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; `&dyn Repo` is !Send"
)]
async fn walk_commits(
	workspace: &Workspace,
	repo: &dyn Repo,
	count: usize,
	context: &'static str,
) -> Result<Vec<Commit>> {
	if count == 0 {
		return Ok(Vec::new());
	}
	let Some(wc_id) = repo
		.view()
		.get_wc_commit_id(workspace.workspace_name())
		.cloned()
	else {
		return Ok(Vec::new());
	};
	let root_id = repo.store().root_commit_id();
	if &wc_id == root_id {
		return Ok(Vec::new());
	}
	let wc_commit = repo
		.store()
		.get_commit_async(&wc_id)
		.await
		.map_err(|err| Error::backend(context, err))?;
	let mut queued = BTreeSet::from([wc_id]);
	let mut heap = BinaryHeap::from([(wc_commit.committer().timestamp, wc_commit)]);
	let mut commits = Vec::with_capacity(count);
	while let Some((_, commit)) = heap.pop() {
		for parent in commit
			.parents()
			.await
			.map_err(|err| Error::backend(context, err))?
		{
			if parent.id() != root_id && queued.insert(parent.id().clone()) {
				heap.push((parent.committer().timestamp, parent));
			}
		}
		commits.push(commit);
		if commits.len() == count {
			break;
		}
	}
	Ok(commits)
}

fn commit_subject(commit: &Commit) -> String {
	commit
		.description()
		.lines()
		.next()
		.unwrap_or_default()
		.to_owned()
}

#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; jj-lib's index futures are !Send"
)]
async fn resolve_commit_id(
	workspace: &Workspace,
	repo: &dyn Repo,
	rev: &str,
) -> Result<Option<CommitId>> {
	if rev == "@" {
		return Ok(repo
			.view()
			.get_wc_commit_id(workspace.workspace_name())
			.cloned());
	}
	if let Some(prefix) = HexPrefix::try_from_reverse_hex(rev) {
		let resolution = repo
			.resolve_change_id_prefix(&prefix)
			.await
			.map_err(|err| Error::backend("jj show", err))?;
		if let PrefixResolution::SingleMatch(targets) = resolution {
			let mut visible = targets.visible_with_offsets().map(|(_, id)| id.clone());
			let first = visible.next();
			if first.is_some() && visible.next().is_none() {
				return Ok(first);
			}
		}
	}
	if let Some(prefix) = HexPrefix::try_from_hex(rev) {
		let resolution = repo
			.index()
			.resolve_commit_id_prefix(&prefix)
			.await
			.map_err(|err| Error::backend("jj show", err))?;
		if let PrefixResolution::SingleMatch(id) = resolution {
			return Ok(Some(id));
		}
	}
	Ok(None)
}

fn user_settings() -> std::result::Result<UserSettings, jj_lib::config::ConfigGetError> {
	let paths = user_config_paths(
		std::env::var_os("JJ_CONFIG"),
		std::env::var_os("XDG_CONFIG_HOME"),
		std::env::var_os("HOME"),
	);
	UserSettings::from_config_and_home_dir(user_config(&paths), std::env::home_dir())
}

/// jj's defaults with the user configuration at `paths` on top, each a TOML
/// file or a directory of them; a path that is neither is skipped. A top layer
/// turns the filesystem monitor off.
fn user_config(paths: &[PathBuf]) -> StackedConfig {
	let mut config = StackedConfig::with_defaults();
	for path in paths {
		if path.is_dir() {
			let _ = config.load_dir(ConfigSource::User, path);
		} else if path.is_file() {
			let _ = config.load_file(ConfigSource::User, path);
		}
	}
	// This build has no watchman: Cargo.toml builds jj-lib with
	// `default-features = false`, so a `fsmonitor.backend = "watchman"` in any
	// configuration makes jj-lib refuse every snapshot ("Cannot query Watchman
	// because jj was not compiled with the `watchman` feature"). Snapshots scan
	// the working copy without a monitor instead.
	config.add_layer(
		ConfigLayer::parse(ConfigSource::CommandArg, "fsmonitor.backend = \"none\"\n")
			.expect("a static TOML document parses"),
	);
	config
}

/// The user configuration paths jj reads, from `JJ_CONFIG`, else
/// `$XDG_CONFIG_HOME/jj` (or `~/.config/jj`) and `~/.jjconfig.toml`. jj 0.46
/// documents `JJ_CONFIG` (`jj help -k config`):
///
/// > If the environment variable is set (even to an empty string), it will be
/// > used instead of any configuration files in the default locations. It can
/// > be a path to a TOML file or a directory of TOML files, which will be
/// > loaded in lexicographic order and merged. Multiple paths can be specified
/// > by separating them with a platform-specific path separator (`:` on
/// > Unix-like systems, `;` on Windows).
///
/// An empty entry names nothing, so an empty `JJ_CONFIG` reads no user
/// configuration.
fn user_config_paths(
	jj_config: Option<OsString>,
	config_home: Option<OsString>,
	home: Option<OsString>,
) -> Vec<PathBuf> {
	if let Some(paths) = jj_config {
		return std::env::split_paths(&paths)
			.filter(|path| !path.as_os_str().is_empty())
			.collect();
	}
	let mut paths = Vec::new();
	if let Some(config_home) = config_home.map(PathBuf::from).or_else(|| {
		home
			.as_ref()
			.map(|home| PathBuf::from(home).join(".config"))
	}) {
		paths.push(config_home.join("jj").join("config.toml"));
		paths.push(config_home.join("jj").join("conf.d"));
	}
	if let Some(home) = home {
		paths.push(PathBuf::from(home).join(".jjconfig.toml"));
	}
	paths
}

/// The size over which a snapshot leaves a new file out of `@`. jj's own
/// limit is its `snapshot.max-new-file-size` setting, which this crate does
/// not read.
const MAX_NEW_FILE_SIZE: u64 = 1024 * 1024;

#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; jj-lib's LockedWorkingCopy is !Sync"
)]
async fn snapshot_working_copy(
	workspace: &mut Workspace,
	repo: Arc<ReadonlyRepo>,
) -> Result<(Arc<ReadonlyRepo>, Vec<SkippedPath>)> {
	let workspace_name = workspace.workspace_name().to_owned();
	let root = workspace.workspace_root().to_owned();
	let Some(initial_wc_id) = repo.view().get_wc_commit_id(&workspace_name).cloned() else {
		return Ok((repo, Vec::new()));
	};
	let initial_wc_commit = repo
		.store()
		.get_commit_async(&initial_wc_id)
		.await
		.map_err(|err| Error::backend("jj snapshot", err))?;
	let mut locked_workspace = workspace
		.start_working_copy_mutation()
		.await
		.map_err(|err| Error::backend("jj snapshot", err))?;
	let (repo, wc_commit) = match WorkingCopyFreshness::check_stale(
		locked_workspace.locked_wc(),
		&initial_wc_commit,
		&repo,
	)
	.await
	.map_err(|err| Error::backend("jj snapshot", err))?
	{
		WorkingCopyFreshness::Fresh => (repo, initial_wc_commit),
		WorkingCopyFreshness::Updated(operation) => {
			let repo = repo
				.loader()
				.load_at(&operation)
				.await
				.map_err(|err| Error::backend("jj snapshot", err))?;
			let Some(wc_id) = repo.view().get_wc_commit_id(&workspace_name) else {
				return Ok((repo, Vec::new()));
			};
			let wc_commit = repo
				.store()
				.get_commit_async(wc_id)
				.await
				.map_err(|err| Error::backend("jj snapshot", err))?;
			(repo, wc_commit)
		},
		WorkingCopyFreshness::WorkingCopyStale => {
			return Err(Error::backend(
				"jj snapshot",
				"working copy is stale; run `jj workspace update-stale`",
			));
		},
		WorkingCopyFreshness::SiblingOperation => {
			return Err(Error::backend(
				"jj snapshot",
				"working copy operation is a sibling of the current repository operation",
			));
		},
	};
	let everything = EverythingMatcher;
	let nothing = NothingMatcher;
	let options = SnapshotOptions {
		base_ignores:           GitIgnoreFile::empty(),
		progress:               None,
		start_tracking_matcher: &everything,
		force_tracking_matcher: &nothing,
		max_new_file_size:      MAX_NEW_FILE_SIZE,
	};
	let (new_tree, stats) = locked_workspace
		.locked_wc()
		.snapshot(&options)
		.await
		.map_err(|err| Error::backend("jj snapshot", err))?;
	// jj-lib leaves these paths out of `@` and only counts them; jj's CLI
	// prints them. Each is returned to the caller and logged here.
	let skipped = skipped_paths(&root, stats);
	for path in &skipped {
		log::warn!("{}", skip_warning(path));
	}
	let repo = if new_tree.tree_ids_and_labels() == wc_commit.tree().tree_ids_and_labels() {
		repo
	} else {
		let mut transaction = repo.start_transaction();
		transaction.set_workspace_name(&workspace_name);
		transaction.set_is_snapshot(true);
		let new_commit = transaction
			.repo_mut()
			.rewrite_commit(&wc_commit)
			.set_tree(new_tree)
			.write()
			.await
			.map_err(|err| Error::backend("jj snapshot", err))?;
		transaction
			.repo_mut()
			.set_wc_commit(workspace_name, new_commit.id().clone())
			.map_err(|err| Error::backend("jj snapshot", err))?;
		transaction
			.repo_mut()
			.rebase_descendants()
			.await
			.map_err(|err| Error::backend("jj snapshot", err))?;
		transaction
			.commit("snapshot working copy")
			.await
			.map_err(|err| Error::backend("jj snapshot", err))?
	};
	locked_workspace
		.finish(repo.op_id().clone())
		.await
		.map_err(|err| Error::backend("jj snapshot", err))?;
	Ok((repo, skipped))
}

/// The paths a snapshot left out of `@`, sorted, each with the reason jj-lib
/// gave. A name that is not UTF-8 cannot be a jj path at all: it is rendered
/// with U+FFFD, and a directory, whose whole contents stay out, ends in `/`.
fn skipped_paths(root: &Path, stats: SnapshotStats) -> Vec<SkippedPath> {
	let mut skipped = Vec::new();
	for (dir, name) in stats.invalid_utf8_paths {
		let mut path = dir.as_internal_file_string().to_owned();
		if !path.is_empty() {
			path.push('/');
		}
		path.push_str(&name.to_string_lossy());
		let on_disk = root.join(dir.as_internal_file_string()).join(&name);
		if std::fs::symlink_metadata(on_disk).is_ok_and(|meta| meta.is_dir()) {
			path.push('/');
		}
		skipped.push(SkippedPath { path, reason: SkipReason::NotUtf8 });
	}
	for (path, reason) in stats.untracked_paths {
		let reason = match reason {
			UntrackedReason::FileTooLarge { size, max_size } => {
				SkipReason::TooLarge { size, limit: max_size }
			},
			UntrackedReason::FileNotAutoTracked => SkipReason::NotAutoTracked,
		};
		skipped.push(SkippedPath { path: path.as_internal_file_string().to_owned(), reason });
	}
	skipped.sort_by(|left, right| left.path.cmp(&right.path));
	skipped
}

/// The warning logged for one path a snapshot left out of `@`.
fn skip_warning(skipped: &SkippedPath) -> String {
	let why = match skipped.reason {
		SkipReason::NotUtf8 => "its name is not UTF-8, which a jj path cannot hold".to_owned(),
		SkipReason::TooLarge { size, limit } => format!(
			"it is a new file of {size} bytes, over the {limit}-byte limit for new files; jj's own \
			 limit is its snapshot.max-new-file-size setting, which pi-vcs does not read"
		),
		SkipReason::NotAutoTracked => "it does not match jj's snapshot.auto-track".to_owned(),
	};
	format!("jj snapshot: {} stays untracked: {why}", skipped.path)
}

/// The skipped paths `files` selects (every one when it is empty), as the
/// status and diff readers select changes.
fn skipped_for(skipped: Vec<SkippedPath>, files: &[String]) -> Vec<SkippedPath> {
	skipped
		.into_iter()
		.filter(|skipped| {
			files.is_empty()
				|| files
					.iter()
					.any(|file| matches_path(skipped.path.trim_end_matches('/'), file.trim_matches('/')))
		})
		.collect()
}

#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; `&dyn Repo` is !Send"
)]
async fn working_copy_trees(
	workspace: &Workspace,
	repo: &dyn Repo,
	context: &'static str,
) -> Result<Option<(MergedTree, MergedTree, CopyRecords)>> {
	let Some(wc_id) = repo.view().get_wc_commit_id(workspace.workspace_name()) else {
		return Ok(None);
	};
	let commit = repo
		.store()
		.get_commit_async(wc_id)
		.await
		.map_err(|err| Error::backend(context, err))?;
	let parent_tree = commit
		.parent_tree(repo)
		.await
		.map_err(|err| Error::backend(context, err))?;
	// Renames and copies come from the backend (the git backend runs gix
	// rewrite tracking between the two trees, as `jj status` does); tree
	// entries alone carry no copy information because snapshots never assign
	// copy ids.
	let mut copies = CopyRecords::default();
	for parent_id in commit.parent_ids() {
		let records = repo
			.store()
			.get_copy_records(None, parent_id, commit.id())
			.map_err(|err| Error::backend(context, err))?
			.try_collect::<Vec<_>>()
			.await
			.map_err(|err| Error::backend(context, err))?;
		copies.add_records(records);
	}
	Ok(Some((parent_tree, commit.tree(), copies)))
}

fn tree_entries(
	tree: &MergedTree,
	context: &'static str,
) -> Result<BTreeMap<RepoPathBuf, MergedTreeValue>> {
	tree
		.entries()
		.map(|(path, value)| {
			value
				.map(|value| (path, value))
				.map_err(|err| Error::backend(context, err))
		})
		.collect()
}

fn collect_changes(
	before_tree: &MergedTree,
	after_tree: &MergedTree,
	copies: &CopyRecords,
	files: &[String],
	context: &'static str,
) -> Result<Vec<TreeChange>> {
	let before = tree_entries(before_tree, context)?;
	let after = tree_entries(after_tree, context)?;
	let mut changes = Vec::new();
	let mut removed: BTreeSet<RepoPathBuf> = before
		.keys()
		.filter(|path| !after.contains_key(*path))
		.cloned()
		.collect();

	for (path, after_value) in &after {
		if let Some(before_value) = before.get(path) {
			if before_value != after_value && path_selected(path, path, files) {
				changes.push(TreeChange {
					before_path:    path.clone(),
					after_path:     path.clone(),
					before:         before_value.clone(),
					after:          after_value.clone(),
					copy_operation: None,
				});
			}
			continue;
		}

		let source = copies
			.for_target(path)
			.map(|record| &record.source)
			.filter(|source_path| before.contains_key(*source_path));
		if let Some(source_path) = source {
			let operation = if removed.remove(source_path) {
				"rename"
			} else {
				"copy"
			};
			if path_selected(source_path, path, files) {
				changes.push(TreeChange {
					before_path:    source_path.clone(),
					after_path:     path.clone(),
					before:         before[source_path].clone(),
					after:          after_value.clone(),
					copy_operation: Some(operation),
				});
			}
		} else if path_selected(path, path, files) {
			changes.push(TreeChange {
				before_path:    path.clone(),
				after_path:     path.clone(),
				before:         MergedTreeValue::absent(),
				after:          after_value.clone(),
				copy_operation: None,
			});
		}
	}

	for path in removed {
		if path_selected(&path, &path, files) {
			changes.push(TreeChange {
				before_path:    path.clone(),
				after_path:     path.clone(),
				before:         before[&path].clone(),
				after:          MergedTreeValue::absent(),
				copy_operation: None,
			});
		}
	}
	changes.sort_by(|left, right| left.after_path.cmp(&right.after_path));
	Ok(changes)
}
fn render_status_porcelain(changes: &[TreeChange], nul_terminated: bool) -> String {
	let mut output = String::new();
	for change in changes {
		output.push_str(status_code(change));
		output.push(' ');
		let before_path = change.before_path.as_internal_file_string();
		let after_path = change.after_path.as_internal_file_string();
		if nul_terminated {
			output.push_str(after_path);
			output.push('\0');
			if change.copy_operation.is_some() {
				output.push_str(before_path);
				output.push('\0');
			}
		} else {
			if change.copy_operation.is_some() {
				output.push_str(before_path);
				output.push_str(" -> ");
			}
			output.push_str(after_path);
			output.push('\n');
		}
	}
	output
}

fn status_code(change: &TreeChange) -> &'static str {
	if change.after.as_resolved().is_none() {
		return "UU";
	}
	match change.copy_operation {
		Some("rename") => "R ",
		Some("copy") => "C ",
		_ if change.before.is_absent() => "A ",
		_ if change.after.is_absent() => "D ",
		_ => "M ",
	}
}

fn path_selected(before: &RepoPath, after: &RepoPath, files: &[String]) -> bool {
	files.is_empty()
		|| files.iter().any(|file| {
			let file = file.trim_matches('/');
			matches_path(before.as_internal_file_string(), file)
				|| matches_path(after.as_internal_file_string(), file)
		})
}

fn matches_path(path: &str, prefix: &str) -> bool {
	prefix.is_empty()
		|| path == prefix
		|| path
			.strip_prefix(prefix)
			.is_some_and(|tail| tail.starts_with('/'))
}
#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; `&dyn Repo` is !Send"
)]
async fn render_numstat(
	repo: &dyn Repo,
	before_tree: &MergedTree,
	after_tree: &MergedTree,
	changes: Vec<TreeChange>,
) -> Result<Vec<NumstatEntry>> {
	let options = conflict_materialize_options(repo);
	let mut entries = Vec::with_capacity(changes.len());
	for change in changes {
		let (before_part, after_part) =
			materialize_diff_parts(repo, before_tree, after_tree, &change, &options).await?;
		let (added, removed) = if before_part.content.is_binary || after_part.content.is_binary {
			(None, None)
		} else {
			let mut added = 0u32;
			let mut removed = 0u32;
			for hunk in unified_diff_hunks(
				Diff::new(before_part.content.contents.as_ref(), after_part.content.contents.as_ref()),
				0,
				LineCompareMode::Exact,
			) {
				for (line_type, _) in hunk.lines {
					match line_type {
						DiffLineType::Context => {},
						DiffLineType::Removed => removed = removed.saturating_add(1),
						DiffLineType::Added => added = added.saturating_add(1),
					}
				}
			}
			(Some(added), Some(removed))
		};
		entries.push(NumstatEntry {
			path: change.after_path.as_internal_file_string().to_owned(),
			added,
			removed,
		});
	}
	Ok(entries)
}

fn conflict_materialize_options(repo: &dyn Repo) -> ConflictMaterializeOptions {
	ConflictMaterializeOptions {
		marker_style: ConflictMarkerStyle::Diff,
		marker_len:   None,
		merge:        repo.store().merge_options().clone(),
	}
}

#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; `&dyn Repo` is !Send"
)]
async fn materialize_diff_parts(
	repo: &dyn Repo,
	before_tree: &MergedTree,
	after_tree: &MergedTree,
	change: &TreeChange,
	options: &ConflictMaterializeOptions,
) -> Result<(GitDiffPart, GitDiffPart)> {
	let before_value = materialize_tree_value(
		repo.store(),
		&change.before_path,
		change.before.clone(),
		before_tree.labels(),
	)
	.await
	.map_err(|err| Error::backend("jj diff", err))?;
	let after_value = materialize_tree_value(
		repo.store(),
		&change.after_path,
		change.after.clone(),
		after_tree.labels(),
	)
	.await
	.map_err(|err| Error::backend("jj diff", err))?;
	let before_part = git_diff_part(&change.before_path, before_value, options)
		.await
		.map_err(|err| Error::backend("jj diff", err))?;
	let after_part = git_diff_part(&change.after_path, after_value, options)
		.await
		.map_err(|err| Error::backend("jj diff", err))?;
	Ok((before_part, after_part))
}

#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; `&dyn Repo` is !Send"
)]
async fn render_git_diff(
	repo: &dyn Repo,
	before_tree: &MergedTree,
	after_tree: &MergedTree,
	changes: Vec<TreeChange>,
) -> Result<String> {
	let materialize_options = conflict_materialize_options(repo);
	let mut output = Vec::new();
	for change in changes {
		let (before_part, after_part) =
			materialize_diff_parts(repo, before_tree, after_tree, &change, &materialize_options)
				.await?;
		let before_path = change.before_path.as_internal_file_string();
		let after_path = change.after_path.as_internal_file_string();
		output.extend_from_slice(format!("diff --git a/{before_path} b/{after_path}\n").as_bytes());
		match (before_part.mode, after_part.mode) {
			(None, Some(after_mode)) => {
				output.extend_from_slice(format!("new file mode {after_mode}\n").as_bytes());
				output.extend_from_slice(
					format!("index {}..{}\n", before_part.hash, after_part.hash).as_bytes(),
				);
			},
			(Some(before_mode), None) => {
				output.extend_from_slice(format!("deleted file mode {before_mode}\n").as_bytes());
				output.extend_from_slice(
					format!("index {}..{}\n", before_part.hash, after_part.hash).as_bytes(),
				);
			},
			(Some(before_mode), Some(after_mode)) => {
				if let Some(operation) = change.copy_operation {
					output.extend_from_slice(format!("{operation} from {before_path}\n").as_bytes());
					output.extend_from_slice(format!("{operation} to {after_path}\n").as_bytes());
				}
				if before_mode != after_mode {
					output.extend_from_slice(format!("old mode {before_mode}\n").as_bytes());
					output.extend_from_slice(format!("new mode {after_mode}\n").as_bytes());
					if before_part.hash != after_part.hash {
						output.extend_from_slice(
							format!("index {}..{}\n", before_part.hash, after_part.hash).as_bytes(),
						);
					}
				} else if before_part.hash != after_part.hash {
					output.extend_from_slice(
						format!("index {}..{} {before_mode}\n", before_part.hash, after_part.hash)
							.as_bytes(),
					);
				}
			},
			(None, None) => continue,
		}
		if before_part.content.contents == after_part.content.contents {
			continue;
		}
		let before_header = if before_part.mode.is_some() {
			format!("a/{before_path}")
		} else {
			"/dev/null".to_owned()
		};
		let after_header = if after_part.mode.is_some() {
			format!("b/{after_path}")
		} else {
			"/dev/null".to_owned()
		};
		if before_part.content.is_binary || after_part.content.is_binary {
			output.extend_from_slice(
				format!("Binary files {before_header} and {after_header} differ\n").as_bytes(),
			);
			continue;
		}
		output.extend_from_slice(format!("--- {before_header}\n+++ {after_header}\n").as_bytes());
		for hunk in unified_diff_hunks(
			Diff::new(before_part.content.contents.as_ref(), after_part.content.contents.as_ref()),
			DIFF_CONTEXT,
			LineCompareMode::Exact,
		) {
			let before_start = line_number(&hunk.left_line_range);
			let after_start = line_number(&hunk.right_line_range);
			output.extend_from_slice(
				format!(
					"@@ -{},{} +{},{} @@\n",
					before_start,
					hunk.left_line_range.len(),
					after_start,
					hunk.right_line_range.len()
				)
				.as_bytes(),
			);
			for (line_type, tokens) in hunk.lines {
				output.push(match line_type {
					DiffLineType::Context => b' ',
					DiffLineType::Removed => b'-',
					DiffLineType::Added => b'+',
				});
				for (_, content) in &tokens {
					output.extend_from_slice(content);
				}
				if tokens
					.last()
					.is_some_and(|(_, content)| !content.ends_with(b"\n"))
				{
					output.extend_from_slice(b"\n\\ No newline at end of file\n");
				}
			}
		}
	}
	Ok(String::from_utf8_lossy_owned(output))
}

fn line_number(range: &std::ops::Range<usize>) -> usize {
	if range.is_empty() {
		range.start
	} else {
		range.start + 1
	}
}

fn local_bookmarks_for_commit(repo: &dyn Repo, commit_id: &CommitId) -> Vec<String> {
	repo
		.view()
		.local_bookmarks_for_commit(commit_id)
		.map(|(name, _)| name.as_str().to_owned())
		.collect()
}

#[cfg(test)]
mod tests {
	use std::{collections::BTreeMap, fs, path::Path, process::Command};

	use super::*;

	/// `user.name` and `user.email` from the user configuration `JJ_CONFIG`,
	/// `XDG_CONFIG_HOME` and `HOME` select.
	fn configured_user(
		jj_config: Option<OsString>,
		config_home: &Path,
		home: &Path,
	) -> (String, String) {
		let paths = user_config_paths(jj_config, Some(config_home.into()), Some(home.into()));
		let settings = UserSettings::from_config_and_home_dir(user_config(&paths), None).unwrap();
		(settings.user_name().to_owned(), settings.user_email().to_owned())
	}

	/// A home whose default jj configuration names a user, beside a TOML file
	/// naming another and a directory of TOML files naming an email.
	fn jj_config_fixture() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf, PathBuf) {
		let temp = tempfile::tempdir().unwrap();
		let home = temp.path().join("home");
		let config_home = home.join(".config");
		fs::create_dir_all(config_home.join("jj")).unwrap();
		fs::write(config_home.join("jj/config.toml"), "user.name = \"Default Home\"\n").unwrap();
		fs::write(home.join(".jjconfig.toml"), "user.email = \"default@example.com\"\n").unwrap();
		let file = temp.path().join("file.toml");
		fs::write(&file, "user.name = \"From File\"\n").unwrap();
		let dir = temp.path().join("conf.d");
		fs::create_dir(&dir).unwrap();
		fs::write(dir.join("10-email.toml"), "user.email = \"dir@example.com\"\n").unwrap();
		(temp, home, config_home, file, dir)
	}

	#[test]
	fn jj_config_names_one_file() {
		let (_temp, home, config_home, file, _dir) = jj_config_fixture();
		assert_eq!(
			configured_user(Some(file.into()), &config_home, &home),
			("From File".into(), String::new())
		);
	}

	#[test]
	fn jj_config_lists_files_and_directories() {
		let (_temp, home, config_home, file, dir) = jj_config_fixture();
		let list = std::env::join_paths([&file, &dir]).unwrap();
		assert_eq!(
			configured_user(Some(list), &config_home, &home),
			("From File".into(), "dir@example.com".into())
		);
	}

	#[test]
	fn empty_jj_config_reads_no_user_configuration() {
		let (_temp, home, config_home, ..) = jj_config_fixture();
		assert_eq!(
			configured_user(Some(OsString::new()), &config_home, &home),
			(String::new(), String::new())
		);
	}

	#[test]
	fn unset_jj_config_reads_the_default_locations() {
		let (_temp, home, config_home, ..) = jj_config_fixture();
		assert_eq!(
			configured_user(None, &config_home, &home),
			("Default Home".into(), "default@example.com".into())
		);
	}

	#[test]
	fn user_config_naming_watchman_still_snapshots() {
		let temp = tempfile::tempdir().unwrap();
		let watchman = temp.path().join("watchman.toml");
		fs::write(&watchman, "[fsmonitor]\nbackend = \"watchman\"\n").unwrap();
		let settings =
			UserSettings::from_config_and_home_dir(user_config(&[watchman]), None).unwrap();
		let root = temp.path().join("repo");
		fs::create_dir(&root).unwrap();
		let runtime = tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.unwrap();
		runtime
			.block_on(Workspace::init_internal_git(&settings, &root, gix::hash::Kind::Sha1))
			.unwrap();
		fs::write(root.join("alpha.txt"), "one\n").unwrap();
		let mut workspace = Workspace::load(
			&settings,
			&root,
			&default_backend_factories(),
			&default_working_copy_factories(),
		)
		.unwrap();
		let snapshot = runtime.block_on(async {
			let repo = workspace.repo_loader().load_at_head().await.unwrap();
			snapshot_working_copy(&mut workspace, repo)
				.await
				.map(|_| ())
		});
		assert!(snapshot.is_ok(), "{snapshot:?}");
	}

	fn init_internal_jj(root: &Path) {
		let settings = user_settings().unwrap();
		let runtime = tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.unwrap();
		runtime
			.block_on(Workspace::init_internal_git(&settings, root, gix::hash::Kind::Sha1))
			.unwrap();
	}

	/// Whether the jj CLI runs here; when not, the calling test skips, after
	/// this prints `skipped: <reason>`.
	fn jj_available() -> bool {
		match Command::new("jj").arg("--version").output() {
			Ok(_) => true,
			Err(err) => {
				eprintln!("skipped: no jj CLI on PATH: {err}");
				false
			},
		}
	}

	fn run_jj(root: &Path, args: &[&str]) -> String {
		let output = Command::new("jj")
			.current_dir(root)
			.env("JJ_USER", "VCS Test")
			.env("JJ_EMAIL", "vcs@example.com")
			.args(args)
			.output()
			.unwrap();
		assert!(output.status.success(), "jj {args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout).unwrap()
	}

	fn parse_label(raw: &str) -> Option<String> {
		let mut change_id = None;
		for line in raw.lines() {
			let (change, bookmarks) = line.split_once('|').unwrap_or((line, ""));
			if change_id.is_none() && !change.trim().is_empty() {
				change_id = Some(change.trim().to_owned());
			}
			if !bookmarks.trim().is_empty() {
				return Some(bookmarks.split_whitespace().collect::<Vec<_>>().join(" "));
			}
		}
		change_id
	}

	fn parse_summary(raw: &str) -> StatusSummary {
		let mut summary = StatusSummary::default();
		for line in raw.lines() {
			match line.trim().as_bytes().first() {
				Some(b'A') => summary.untracked += 1,
				Some(_) => summary.unstaged += 1,
				None => {},
			}
		}
		summary
	}

	fn patch_files(raw: &str) -> BTreeSet<String> {
		raw.lines()
			.filter_map(|line| line.strip_prefix("diff --git a/"))
			.filter_map(|line| line.split_once(" b/").map(|(_, path)| path.to_owned()))
			.collect()
	}

	fn parse_status_nul(raw: &str) -> Vec<(String, Vec<String>)> {
		let mut entries = Vec::new();
		let mut index = 0;
		while index + 3 <= raw.len() {
			let token = raw[index..index + 3].to_owned();
			index += 3;
			let Some(path_end) = raw[index..].find('\0').map(|offset| index + offset) else {
				break;
			};
			let mut paths = vec![raw[index..path_end].to_owned()];
			index = path_end + 1;
			if token.starts_with('R') || token.starts_with('C') {
				let Some(path_end) = raw[index..].find('\0').map(|offset| index + offset) else {
					break;
				};
				paths.push(raw[index..path_end].to_owned());
				index = path_end + 1;
			}
			entries.push((token, paths));
		}
		entries
	}

	fn patch_numstat(raw: &str) -> BTreeMap<String, (u32, u32)> {
		let mut counts = BTreeMap::new();
		let mut current = None;
		for line in raw.lines() {
			if let Some(header) = line.strip_prefix("diff --git a/") {
				current = header.split_once(" b/").map(|(_, path)| path.to_owned());
				if let Some(path) = &current {
					counts.insert(path.clone(), (0, 0));
				}
				continue;
			}
			let Some(path) = &current else {
				continue;
			};
			let count = counts.get_mut(path).unwrap();
			if line.starts_with('+') && !line.starts_with("+++") {
				count.0 += 1;
			} else if line.starts_with('-') && !line.starts_with("---") {
				count.1 += 1;
			}
		}
		counts
	}

	#[test]
	fn portable_jj_reads_work_without_the_jj_cli() {
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\ntwo\n").unwrap();
		let repo = crate::detect(temp.path()).unwrap().unwrap();
		assert_eq!(repo.kind(), crate::VcsKind::Jj);
		assert_eq!(repo.primary_root(), temp.path());
		assert_eq!(repo.watch_target(), temp.path().join(".jj/repo/op_heads/heads"));

		let patch = repo
			.diff_text(&crate::DiffOptions::default())
			.unwrap()
			.value;
		assert!(patch.contains("diff --git a/alpha.txt b/alpha.txt"));
		assert_eq!(repo.status_porcelain(&StatusOptions::default()).unwrap(), "A  alpha.txt\n");
		let nul = repo
			.status_porcelain(&StatusOptions { nul_terminated: true, ..StatusOptions::default() })
			.unwrap();
		assert_eq!(parse_status_nul(&nul), vec![("A  ".to_owned(), vec!["alpha.txt".to_owned()])]);
		assert_eq!(
			repo
				.changed_files(&crate::DiffOptions::default())
				.unwrap()
				.value,
			vec!["alpha.txt"]
		);
		assert_eq!(repo.numstat(&crate::DiffOptions::default()).unwrap().value, vec![NumstatEntry {
			path:    "alpha.txt".to_owned(),
			added:   Some(2),
			removed: Some(0),
		}]);
		assert_eq!(repo.ls_files(false, false).unwrap(), vec!["alpha.txt"]);
		assert_eq!(repo.ls_files(true, true).unwrap(), Vec::<String>::new());

		let head = repo.head_id().unwrap().unwrap();
		let details = repo.commit_details("@").unwrap();
		assert_eq!(details.sha, head);
		assert_eq!(details.parents, Vec::<String>::new());
		assert_eq!(details.message, "");
		assert_eq!(repo.log_subjects(1).unwrap(), vec![""]);
		let lines = repo.log_onelines(1).unwrap();
		assert_eq!(lines.len(), 1);
		let (change_id, subject) = lines[0].split_once(' ').unwrap();
		assert!(change_id.len() >= 8);
		assert_eq!(subject, "");
	}

	// Regression: `require_jj_diff_options` used to reject `max_bytes` on every
	// jj operation that shared it, even though only `diff_text` renders text
	// and needs the cap honored. A caller reusing one `DiffOptions` across
	// `diffText`/`changedFiles`/`numstat` calls got `Unsupported` on the two
	// operations that never look at `max_bytes` at all.
	#[test]
	fn max_bytes_is_inert_for_non_rendering_jj_queries() {
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\ntwo\n").unwrap();
		let repo = crate::detect(temp.path()).unwrap().unwrap();

		let capped = crate::DiffOptions { max_bytes: Some(1), ..crate::DiffOptions::default() };
		assert_eq!(repo.changed_files(&capped).unwrap().value, vec!["alpha.txt"]);
		assert_eq!(repo.numstat(&capped).unwrap().value, vec![NumstatEntry {
			path:    "alpha.txt".to_owned(),
			added:   Some(2),
			removed: Some(0),
		}]);

		let err = repo.diff_text(&capped).unwrap_err();
		assert_eq!(err.kind(), "Unsupported");
		assert!(matches!(err, crate::Error::Unsupported {
			operation: "diffMaxBytes",
			backend:   crate::VcsKind::Jj,
		}));
	}

	#[test]
	fn jj_operations_match_cli() {
		if !jj_available() {
			return;
		}
		let temp = tempfile::tempdir().unwrap();
		run_jj(temp.path(), &["git", "init", "."]);
		std::fs::write(temp.path().join("alpha.txt"), "one\ntwo\n").unwrap();
		run_jj(temp.path(), &["bookmark", "create", "main", "-r", "@"]);
		let workspace = JjWorkspace::require(temp.path()).unwrap();

		let label_raw = run_jj(temp.path(), &[
			"log",
			"--no-graph",
			"--ignore-working-copy",
			"-r",
			"@ | heads(::@ & bookmarks())",
			"-T",
			"change_id.shortest(8) ++ \"|\" ++ local_bookmarks ++ \"\\n\"",
		]);
		assert_eq!(workspace.working_copy_label().unwrap(), parse_label(&label_raw));

		let summary_raw =
			run_jj(temp.path(), &["diff", "-r", "@", "--summary", "--ignore-working-copy"]);
		assert_eq!(workspace.status_summary().unwrap(), parse_summary(&summary_raw));

		let expected_patch = run_jj(temp.path(), &["diff", "--git", "--ignore-working-copy"]);
		let actual_patch = workspace.diff_text(&[], false).unwrap().value;
		assert_eq!(patch_files(&actual_patch), patch_files(&expected_patch));
		assert_eq!(
			actual_patch
				.lines()
				.filter(|line| line.starts_with("@@ "))
				.count(),
			expected_patch
				.lines()
				.filter(|line| line.starts_with("@@ "))
				.count()
		);
	}

	#[test]
	fn jj_portable_status_log_and_numstat_match_cli_fixture() {
		if !jj_available() {
			return;
		}
		let temp = tempfile::tempdir().unwrap();
		run_jj(temp.path(), &["git", "init", "."]);
		fs::write(temp.path().join("rename.txt"), "rename\n").unwrap();
		fs::write(temp.path().join("delete.txt"), "delete\n").unwrap();
		fs::write(temp.path().join("modify.txt"), "before\n").unwrap();
		run_jj(temp.path(), &["commit", "-m", "base"]);
		fs::rename(temp.path().join("rename.txt"), temp.path().join("renamed.txt")).unwrap();
		fs::remove_file(temp.path().join("delete.txt")).unwrap();
		fs::write(temp.path().join("modify.txt"), "after\n").unwrap();
		fs::write(temp.path().join("added.txt"), "added\n").unwrap();
		let workspace = JjWorkspace::require(temp.path()).unwrap();
		let patch = workspace.diff_text(&[], true).unwrap().value;

		let lines = workspace
			.status_porcelain(&StatusOptions::default())
			.unwrap();
		assert!(lines.contains("A  added.txt\n"));
		assert!(lines.contains("D  delete.txt\n"));
		assert!(lines.contains("M  modify.txt\n"));
		assert!(lines.contains("R  rename.txt -> renamed.txt\n"));
		let nul = workspace
			.status_porcelain(&StatusOptions { nul_terminated: true, ..StatusOptions::default() })
			.unwrap();
		let framed = parse_status_nul(&nul);
		assert!(
			framed
				.contains(&("R  ".to_owned(), vec!["renamed.txt".to_owned(), "rename.txt".to_owned()]))
		);

		let actual_numstat = workspace
			.numstat(&[])
			.unwrap()
			.value
			.into_iter()
			.map(|entry| (entry.path, (entry.added.unwrap(), entry.removed.unwrap())))
			.collect::<BTreeMap<_, _>>();
		assert_eq!(actual_numstat, patch_numstat(&patch));
		assert_eq!(workspace.ls_files(true).unwrap(), Vec::<String>::new());

		let log = workspace.log_onelines(2).unwrap();
		assert_eq!(log.len(), 2);
		assert!(log[1].ends_with(" base"));
		let details = workspace.commit_details("@").unwrap();
		assert_eq!(details.sha, workspace.head_id().unwrap().unwrap());
		assert_eq!(details.parents.len(), 1);
	}

	/// A read opens the repo at head, which merges divergent operation heads
	/// and writes the merged view. Since 0.46, `jj` colocates secondary
	/// workspaces through Git worktrees and records each one's Git HEAD in that
	/// view; a jj-lib older than that field dropped it on the write, and the
	/// workspace's next `jj` command re-imported HEAD and replaced its
	/// working-copy commit with a new empty one.
	#[test]
	fn reading_over_divergent_op_heads_keeps_colocated_workspace_working_copy() {
		if !jj_available() {
			return;
		}
		let temp = tempfile::tempdir().unwrap();
		let quiet = ["--config", "fsmonitor.backend=none"];
		let jj = |root: &Path, args: &[&str]| run_jj(root, &[&quiet[..], args].concat());
		jj(temp.path(), &["git", "init", "--colocate", "main"]);
		let main = temp.path().join("main");
		fs::write(main.join("a.txt"), "a\n").unwrap();
		jj(&main, &["commit", "-m", "base"]);
		jj(&main, &["--config", "git.colocate=true", "workspace", "add", "../colocated"]);
		let colocated = temp.path().join("colocated");
		if !colocated.join(".git").exists() {
			// This `jj` predates colocated secondary workspaces, so it records no
			// Git HEAD for one and the read has nothing to drop.
			return;
		}
		jj(&colocated, &["describe", "-m", "work in colocated"]);
		// A pure-jj workspace for the reader: with no `.git` beside it,
		// detection takes the jj path.
		jj(&main, &["--config", "git.colocate=false", "workspace", "add", "../reader"]);

		// Two operations forked from the same parent: divergent op heads.
		let op = jj(&main, &["op", "log", "--limit", "1", "--no-graph", "-T", "id"]);
		jj(&main, &["--at-op", op.trim(), "describe", "-m", "side one"]);
		jj(&main, &["--at-op", op.trim(), "bookmark", "create", "side", "-r", "@-"]);

		let repo = crate::detect(&temp.path().join("reader")).unwrap().unwrap();
		assert_eq!(repo.kind(), crate::VcsKind::Jj);
		repo.head_id().unwrap();

		let description = jj(&colocated, &["log", "-r", "@", "--no-graph", "-T", "description"]);
		assert_eq!(
			description, "work in colocated\n",
			"the colocated workspace moved off its working-copy change"
		);
	}

	/// Every warning pi-vcs logged in this test binary, with the thread that
	/// logged it: a snapshot runs on the calling thread's runtime, so a row
	/// reads the warnings of its own thread alone. A dependency's records
	/// (jj-lib's tracing, for one) are no row's subject and stay out.
	static WARNINGS: std::sync::Mutex<Vec<(std::thread::ThreadId, String)>> =
		std::sync::Mutex::new(Vec::new());

	struct Capture;

	impl log::Log for Capture {
		fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
			metadata.level() <= log::Level::Warn && metadata.target().starts_with("pi_vcs")
		}

		fn log(&self, record: &log::Record<'_>) {
			if self.enabled(record.metadata()) {
				WARNINGS
					.lock()
					.unwrap()
					.push((std::thread::current().id(), record.args().to_string()));
			}
		}

		fn flush(&self) {}
	}

	static CAPTURE: Capture = Capture;

	/// `call`'s result and the warnings this thread logged while it ran.
	fn warnings_during<T>(call: impl FnOnce() -> T) -> (T, Vec<String>) {
		static INSTALL: std::sync::Once = std::sync::Once::new();
		INSTALL.call_once(|| {
			log::set_logger(&CAPTURE).expect("no other logger in this test binary");
			log::set_max_level(log::LevelFilter::Warn);
		});
		let me = std::thread::current().id();
		WARNINGS.lock().unwrap().retain(|(thread, _)| *thread != me);
		let value = call();
		let logged = WARNINGS
			.lock()
			.unwrap()
			.iter()
			.filter(|(thread, _)| *thread == me)
			.map(|(_, message)| message.clone())
			.collect();
		(value, logged)
	}

	/// The control for every row below: the capture sees a warning this
	/// thread logs, so a row that reads none read a call that logged none.
	#[test]
	fn the_warning_capture_sees_a_warning() {
		let ((), logged) = warnings_during(|| log::warn!("probe"));
		assert_eq!(logged, vec!["probe"]);
	}

	/// Why the row's workspace holds a path a snapshot leaves out of `@`.
	#[derive(Clone, Copy)]
	enum Skip {
		/// `x\xfd`, a name that is not UTF-8 (Linux: macOS refuses such a
		/// name, and Windows names are UTF-16).
		#[cfg(target_os = "linux")]
		NotUtf8,
		/// `big.bin`, a new file one byte over the 1 MiB limit.
		TooLarge,
	}

	/// A jj workspace, made without the jj CLI, whose working copy holds
	/// `alpha.txt`, which a snapshot takes into `@`, and the path `skip`
	/// names, which it leaves out; with that path as the caller must get it
	/// back, and the warning the snapshot must log for it.
	fn skipping_workspace(skip: Skip) -> (tempfile::TempDir, crate::Repo, SkippedPath, String) {
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\n").unwrap();
		let (skipped, why) = match skip {
			#[cfg(target_os = "linux")]
			Skip::NotUtf8 => {
				use std::os::unix::ffi::OsStrExt;
				fs::write(temp.path().join(std::ffi::OsStr::from_bytes(b"x\xfd")), "new\n").unwrap();
				(
					SkippedPath { path: "x\u{FFFD}".to_owned(), reason: SkipReason::NotUtf8 },
					"its name is not UTF-8, which a jj path cannot hold".to_owned(),
				)
			},
			Skip::TooLarge => {
				fs::write(temp.path().join("big.bin"), vec![b'a'; 1024 * 1024 + 1]).unwrap();
				(
					SkippedPath {
						path:   "big.bin".to_owned(),
						reason: SkipReason::TooLarge { size: 1024 * 1024 + 1, limit: 1024 * 1024 },
					},
					"it is a new file of 1048577 bytes, over the 1048576-byte limit for new files; \
					 jj's own limit is its snapshot.max-new-file-size setting, which pi-vcs does not \
					 read"
						.to_owned(),
				)
			},
		};
		let warning = format!("jj snapshot: {} stays untracked: {why}", skipped.path);
		let repo = crate::detect(temp.path()).unwrap().unwrap();
		assert_eq!(repo.kind(), crate::VcsKind::Jj);
		(temp, repo, skipped, warning)
	}

	/// The text of `repo`'s patch and the paths the call reports left out.
	fn diff_text_of(repo: &crate::Repo, options: &crate::DiffOptions) -> (String, Vec<SkippedPath>) {
		let result = repo.diff_text(options).unwrap();
		(result.value, result.skipped)
	}

	fn changed_files_of(
		repo: &crate::Repo,
		options: &crate::DiffOptions,
	) -> (Vec<String>, Vec<SkippedPath>) {
		let result = repo.changed_files(options).unwrap();
		(result.value, result.skipped)
	}

	fn numstat_of(
		repo: &crate::Repo,
		options: &crate::DiffOptions,
	) -> (Vec<NumstatEntry>, Vec<SkippedPath>) {
		let result = repo.numstat(options).unwrap();
		(result.value, result.skipped)
	}

	fn uncommitted_diff_of(repo: &crate::Repo) -> (String, Vec<SkippedPath>) {
		let result = repo.uncommitted_diff(&[]).unwrap();
		(result.value, result.skipped)
	}

	/// Status shows the left-out path as untracked, as `git status` shows an
	/// untracked file, after the change the snapshot took.
	fn status_shows_the_skipped_path(skip: Skip) {
		let (_temp, repo, skipped, warning) = skipping_workspace(skip);
		let (status, logged) =
			warnings_during(|| repo.status_porcelain(&StatusOptions::default()).unwrap());
		assert_eq!(status, format!("A  alpha.txt\n?? {}\n", skipped.path));
		assert_eq!(logged, vec![warning]);
	}

	/// The status counts take the left-out path as untracked, beside the
	/// file the snapshot added.
	fn status_summary_counts_the_skipped_path(skip: Skip) {
		let (_temp, repo, _skipped, warning) = skipping_workspace(skip);
		let (summary, logged) = warnings_during(|| repo.status_summary().unwrap());
		assert_eq!(summary, StatusSummary { untracked: 2, ..StatusSummary::default() });
		assert_eq!(logged, vec![warning]);
	}

	/// The untracked list is the left-out path: jj snapshots every other
	/// path into `@`.
	fn untracked_list_is_the_skipped_path(skip: Skip) {
		let (_temp, repo, skipped, warning) = skipping_workspace(skip);
		let (untracked, logged) = warnings_during(|| repo.ls_files(true, true).unwrap());
		assert_eq!(untracked, vec![skipped.path]);
		assert_eq!(logged, vec![warning]);
	}

	fn diff_text_returns_the_skipped_path(skip: Skip) {
		let (_temp, repo, skipped, warning) = skipping_workspace(skip);
		let ((patch, left_out), logged) =
			warnings_during(|| diff_text_of(&repo, &crate::DiffOptions::default()));
		assert!(patch.contains("diff --git a/alpha.txt b/alpha.txt"), "{patch}");
		assert_eq!(left_out, vec![skipped]);
		assert_eq!(logged, vec![warning]);
	}

	/// A call scoped to other files gets no left-out path back: the control
	/// that the path is the one the call selects.
	fn changed_files_returns_the_skipped_path(skip: Skip) {
		let (_temp, repo, skipped, warning) = skipping_workspace(skip);
		let ((changed, left_out), logged) =
			warnings_during(|| changed_files_of(&repo, &crate::DiffOptions::default()));
		assert_eq!(changed, vec!["alpha.txt"]);
		assert_eq!(left_out, vec![skipped]);
		assert_eq!(logged, vec![warning.clone()]);
		let scoped = crate::DiffOptions { files: vec!["alpha.txt".to_owned()], ..Default::default() };
		let ((changed, left_out), logged) = warnings_during(|| changed_files_of(&repo, &scoped));
		assert_eq!(changed, vec!["alpha.txt"]);
		assert_eq!(left_out, Vec::new());
		assert_eq!(logged, vec![warning]);
	}

	fn numstat_returns_the_skipped_path(skip: Skip) {
		let (_temp, repo, skipped, warning) = skipping_workspace(skip);
		let ((counts, left_out), logged) =
			warnings_during(|| numstat_of(&repo, &crate::DiffOptions::default()));
		assert_eq!(counts, vec![NumstatEntry {
			path:    "alpha.txt".to_owned(),
			added:   Some(1),
			removed: Some(0),
		}]);
		assert_eq!(left_out, vec![skipped]);
		assert_eq!(logged, vec![warning]);
	}

	fn uncommitted_diff_returns_the_skipped_path(skip: Skip) {
		let (_temp, repo, skipped, warning) = skipping_workspace(skip);
		let ((patch, left_out), logged) = warnings_during(|| uncommitted_diff_of(&repo));
		assert!(patch.contains("diff --git a/alpha.txt b/alpha.txt"), "{patch}");
		assert_eq!(left_out, vec![skipped]);
		assert_eq!(logged, vec![warning]);
	}

	/// One row per call for a name that is not UTF-8.
	#[cfg(target_os = "linux")]
	mod not_utf8 {
		use super::Skip;

		#[test]
		fn status() {
			super::status_shows_the_skipped_path(Skip::NotUtf8);
		}

		#[test]
		fn status_summary() {
			super::status_summary_counts_the_skipped_path(Skip::NotUtf8);
		}

		#[test]
		fn ls_files_others() {
			super::untracked_list_is_the_skipped_path(Skip::NotUtf8);
		}

		#[test]
		fn diff_text() {
			super::diff_text_returns_the_skipped_path(Skip::NotUtf8);
		}

		#[test]
		fn changed_files() {
			super::changed_files_returns_the_skipped_path(Skip::NotUtf8);
		}

		#[test]
		fn numstat() {
			super::numstat_returns_the_skipped_path(Skip::NotUtf8);
		}

		#[test]
		fn uncommitted_diff() {
			super::uncommitted_diff_returns_the_skipped_path(Skip::NotUtf8);
		}
	}

	/// One row per call for a new file over the size limit.
	mod too_large {
		use super::Skip;

		#[test]
		fn status() {
			super::status_shows_the_skipped_path(Skip::TooLarge);
		}

		#[test]
		fn status_summary() {
			super::status_summary_counts_the_skipped_path(Skip::TooLarge);
		}

		#[test]
		fn ls_files_others() {
			super::untracked_list_is_the_skipped_path(Skip::TooLarge);
		}

		#[test]
		fn diff_text() {
			super::diff_text_returns_the_skipped_path(Skip::TooLarge);
		}

		#[test]
		fn changed_files() {
			super::changed_files_returns_the_skipped_path(Skip::TooLarge);
		}

		#[test]
		fn numstat() {
			super::numstat_returns_the_skipped_path(Skip::TooLarge);
		}

		#[test]
		fn uncommitted_diff() {
			super::uncommitted_diff_returns_the_skipped_path(Skip::TooLarge);
		}
	}
}
