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

use futures::{StreamExt as _, TryStreamExt as _};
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
	fileset::{self, FilesetAliasesMap, FilesetDiagnostics, FilesetParseContext},
	gitignore::GitIgnoreFile,
	matchers::{Matcher, NothingMatcher},
	merge::Diff,
	merged_tree::MergedTree,
	object_id::{HexPrefix, ObjectId as _, PrefixResolution},
	repo::{ReadonlyRepo, Repo},
	repo_path::{RepoPath, RepoPathBuf},
	settings::{HumanByteSize, UserSettings},
	ui_path::RepoPathUiConverter,
	working_copy::{SnapshotOptions, SnapshotStats, UntrackedReason, WorkingCopyFreshness},
	workspace::{DefaultWorkspaceLoaderFactory, Workspace, WorkspaceLoaderFactory as _},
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
					for id in target.adds().flatten() {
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

	/// Count the recorded changes in `@` relative to its merged parent tree.
	/// A path a snapshot leaves out of `@` counts as untracked.
	pub fn status_summary(&self) -> Result<StatusSummary> {
		let mut counts = self.with_current_repo("jj status", |workspace, repo| {
			Box::pin(async move {
				let Some((before, after, copies)) =
					working_copy_trees(workspace, repo.as_ref(), "jj status").await?
				else {
					return Ok(StatusSummary::default());
				};
				let changes = collect_changes(&before, &after, &copies, &[], "jj status").await?;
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
		let skipped = self.left_out_paths("jj status")?;
		counts.untracked = counts
			.untracked
			.saturating_add(u32::try_from(skipped.len()).unwrap_or(u32::MAX));
		Ok(counts)
	}

	/// Render the recorded `@` versus its merged parents in git porcelain-v1
	/// form. Each path a snapshot leaves out of `@` follows as `?? path`, as
	/// git shows an untracked file, unless untracked files are not asked for.
	pub fn status_porcelain(&self, options: &StatusOptions) -> Result<String> {
		let pathspecs = options.pathspecs.clone();
		let nul_terminated = options.nul_terminated;
		let mut output = self.with_current_repo("jj status", {
			let pathspecs = pathspecs.clone();
			move |workspace, repo| {
				Box::pin(async move {
					let Some((before, after, copies)) =
						working_copy_trees(workspace, repo.as_ref(), "jj status").await?
					else {
						return Ok(String::new());
					};
					let changes =
						collect_changes(&before, &after, &copies, &pathspecs, "jj status").await?;
					Ok(render_status_porcelain(&changes, nul_terminated))
				})
			}
		})?;
		if options.untracked != UntrackedMode::No {
			for skipped in skipped_for(self.left_out_paths("jj status")?, &pathspecs) {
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
		let diff =
			self.with_repo(Snapshot::record_if(snapshot), "jj diff", move |workspace, repo| {
				Box::pin(async move {
					let Some((before, after, copies)) =
						working_copy_trees(workspace, repo.as_ref(), "jj diff").await?
					else {
						return Ok(String::new());
					};
					let changes = collect_changes(&before, &after, &copies, &files, "jj diff").await?;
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
		let changed =
			self.with_repo(Snapshot::record_if(snapshot), "jj diff", move |workspace, repo| {
				Box::pin(async move {
					let Some((before, after, copies)) =
						working_copy_trees(workspace, repo.as_ref(), "jj diff").await?
					else {
						return Ok(Vec::new());
					};
					Ok(collect_changes(&before, &after, &copies, &files, "jj diff")
						.await?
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
		let counts = self.with_repo(Snapshot::Record, "jj diff", move |workspace, repo| {
			Box::pin(async move {
				let Some((before, after, copies)) =
					working_copy_trees(workspace, repo.as_ref(), "jj diff").await?
				else {
					return Ok(Vec::new());
				};
				let changes = collect_changes(&before, &after, &copies, &files, "jj diff").await?;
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
				let date = rfc3339(author.timestamp).map_err(|err| Error::backend("jj show", err))?;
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
	/// When `others` is true, list the paths a snapshot leaves out of `@` (a
	/// name that is not UTF-8, a new file over the size limit): jj snapshots
	/// every other non-ignored path into `@`, so these are its only untracked
	/// paths. They are read without recording a snapshot.
	pub fn ls_files(&self, others: bool) -> Result<Vec<String>> {
		if others {
			return Ok(self
				.left_out_paths("jj files")?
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
				Ok(tree_entries(&commit.tree(), "jj files")
					.await?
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
		Ok(self.with_repo(Snapshot::Skip, context, operation)?.value)
	}

	/// The paths a snapshot of the working copy leaves out of `@`, read
	/// without writing to the repository: the snapshot is taken only to learn
	/// them and is then dropped, so `@` is not rewritten, no file is tracked
	/// and no operation is recorded.
	fn left_out_paths(&self, context: &'static str) -> Result<Vec<SkippedPath>> {
		Ok(self
			.with_repo(Snapshot::Peek, context, |_, _| Box::pin(async { Ok::<(), Error>(()) }))?
			.skipped)
	}

	/// Run `operation` on the repository at its head, after what `snapshot`
	/// asks of the working copy, with the paths a snapshot left out of `@`
	/// (none without one).
	fn with_repo<T, F>(
		&self,
		snapshot: Snapshot,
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
		let mut workspace = DefaultWorkspaceLoaderFactory
			.create(&self.root)
			.and_then(|loader| loader.load(&settings, &store_factories, &working_copy_factories))
			.map_err(|err| Error::backend(context, err))?;
		let runtime = tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.map_err(|err| Error::backend(context, err))?;
		runtime.block_on(async move {
			let repo = workspace
				.repo_loader()
				.load_at_head(None)
				.await
				.map_err(|err| Error::backend(context, err))?;
			let (repo, skipped) = match snapshot {
				Snapshot::Skip => (repo, Vec::new()),
				Snapshot::Peek => peek_working_copy(&mut workspace, repo).await?,
				Snapshot::Record => snapshot_working_copy(&mut workspace, repo).await?,
			};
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
	reason = "driven on a per-call current-thread runtime; `&dyn Repo` is !Send"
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

/// Load user files in order, disabling the monitor this build does not support.
fn user_config(paths: &[PathBuf]) -> StackedConfig {
	let mut config = StackedConfig::with_defaults();
	for path in paths {
		if path.is_dir() {
			let _ = config.load_dir(ConfigSource::User, path);
		} else if path.is_file() {
			let _ = config.load_file(ConfigSource::User, path);
		}
	}
	config.add_layer(
		ConfigLayer::parse(ConfigSource::CommandArg, "fsmonitor.backend = \"none\"\n")
			.expect("a static TOML document parses"),
	);
	config
}

/// `JJ_CONFIG` replaces home configuration even when empty; multiple paths use
/// the OS separator.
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

/// What a read does with the working copy before it reads the repository.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Snapshot {
	/// Read `@` as it was last recorded.
	Skip,
	/// Take a snapshot only to learn the paths it leaves out of `@`, and drop
	/// it: `@` is not rewritten and no operation is recorded.
	Peek,
	/// Take a snapshot and record it in `@`, as `jj diff` does.
	Record,
}

impl Snapshot {
	const fn record_if(record: bool) -> Self {
		if record { Self::Record } else { Self::Skip }
	}
}

/// What a snapshot of the working copy reads from the user's jj settings, as
/// jj's own snapshot does, so a path jj leaves out of `@` is one this crate
/// leaves out and names too: `snapshot.max-new-file-size`, the size over
/// which a new file stays out, and `snapshot.auto-track`, the fileset of new
/// files that are tracked.
struct SnapshotSettings {
	max_new_file_size: u64,
	auto_track:        Box<dyn Matcher>,
}

impl SnapshotSettings {
	/// jj's defaults where a setting is not set: 1 MiB and `all()`.
	const DEFAULT_AUTO_TRACK: &str = "all()";
	const DEFAULT_MAX_NEW_FILE_SIZE: u64 = 1024 * 1024;

	/// Read both settings for the workspace at `root`, as the jj CLI reads
	/// them. A value jj cannot read is refused with an error that names the
	/// setting, as the jj CLI refuses it: a default in its place would leave
	/// out of the status a path jj's own snapshot leaves out. A size of 0
	/// means no limit, as it does for the jj CLI. An auto-track path is read
	/// from the workspace root, with the user's `fileset-aliases`.
	fn read(settings: &UserSettings, root: &Path) -> Result<Self> {
		let refused = |name: &str, err: &dyn std::fmt::Display| {
			Error::backend("jj snapshot", format!("{name} cannot be read: {err}"))
		};
		let max_new_file_size = match settings
			.get_value_with("snapshot.max-new-file-size", HumanByteSize::try_from)
		{
			Ok(HumanByteSize(0)) => u64::MAX,
			Ok(HumanByteSize(size)) => size,
			Err(jj_lib::config::ConfigGetError::NotFound { .. }) => Self::DEFAULT_MAX_NEW_FILE_SIZE,
			Err(err) => {
				let source = std::error::Error::source(&err).map(ToString::to_string);
				let shown = source.map_or_else(|| err.to_string(), |source| format!("{err}: {source}"));
				return Err(refused("snapshot.max-new-file-size", &shown));
			},
		};
		let auto_track = match settings.get_string("snapshot.auto-track") {
			Ok(text) => text,
			Err(jj_lib::config::ConfigGetError::NotFound { .. }) => {
				Self::DEFAULT_AUTO_TRACK.to_owned()
			},
			Err(err) => return Err(refused("snapshot.auto-track", &err)),
		};
		let path_converter = RepoPathUiConverter::Fs { cwd: root.to_owned(), base: root.to_owned() };
		let aliases = fileset_aliases(settings).map_err(|err| refused("fileset-aliases", &err))?;
		let context =
			FilesetParseContext { aliases_map: &aliases, path_converter: &path_converter };
		let auto_track = fileset::parse(&mut FilesetDiagnostics::new(), &auto_track, &context)
			.map_err(|err| refused("snapshot.auto-track", &err))?
			.to_matcher();
		Ok(Self { max_new_file_size, auto_track })
	}
}

/// The user's `fileset-aliases`, read from each config layer in order, so a
/// later layer overrides an earlier one, as the jj CLI reads them. An entry
/// the jj CLI skips with a warning (a declaration that does not parse, or a
/// value that is not a string or a table with a `definition` string) is
/// skipped here too; an auto-track that uses it is then refused when it is
/// parsed. A `fileset-aliases` that is not a table is refused.
fn fileset_aliases(settings: &UserSettings) -> std::result::Result<FilesetAliasesMap, String> {
	let mut aliases = FilesetAliasesMap::new();
	for layer in settings.config().layers() {
		let table = match layer.look_up_table("fileset-aliases") {
			Ok(Some(table)) => table,
			Ok(None) => continue,
			Err(item) => return Err(format!("expected a table, but is {}", item.type_name())),
		};
		for (decl, item) in table.iter() {
			let definition = match item.as_table_like() {
				Some(entry) => entry.get("definition").and_then(|item| item.as_str()),
				None => item.as_str(),
			};
			if let Some(definition) = definition {
				let _ = aliases.insert(decl, definition, None);
			}
		}
	}
	Ok(aliases)
}

/// Snapshot the working copy and record it in `@`, as `jj diff` does, with
/// the paths the snapshot left out of `@`.
#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; jj-lib's LockedWorkingCopy is !Sync"
)]
async fn snapshot_working_copy(
	workspace: &mut Workspace,
	repo: Arc<ReadonlyRepo>,
) -> Result<(Arc<ReadonlyRepo>, Vec<SkippedPath>)> {
	take_snapshot(workspace, repo, true).await
}

/// Snapshot the working copy only to learn the paths it leaves out of `@`,
/// and drop it: `@` is not rewritten and no operation is recorded.
#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; jj-lib's LockedWorkingCopy is !Sync"
)]
async fn peek_working_copy(
	workspace: &mut Workspace,
	repo: Arc<ReadonlyRepo>,
) -> Result<(Arc<ReadonlyRepo>, Vec<SkippedPath>)> {
	take_snapshot(workspace, repo, false).await
}

/// A snapshot under the user's snapshot settings, recorded in `@` when
/// `record` is set.
#[allow(
	clippy::future_not_send,
	reason = "driven on a per-call current-thread runtime; jj-lib's LockedWorkingCopy is !Sync"
)]
async fn take_snapshot(
	workspace: &mut Workspace,
	repo: Arc<ReadonlyRepo>,
	record: bool,
) -> Result<(Arc<ReadonlyRepo>, Vec<SkippedPath>)> {
	let settings = SnapshotSettings::read(workspace.settings(), workspace.workspace_root())?;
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
		// A stale working copy cannot be snapshotted, so a peek learns no
		// left-out path from it, and the read goes on from the recorded `@`
		// as it did before there was a peek.
		WorkingCopyFreshness::WorkingCopyStale | WorkingCopyFreshness::SiblingOperation
			if !record =>
		{
			return Ok((repo, Vec::new()));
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
	let nothing = NothingMatcher;
	let options = SnapshotOptions {
		base_ignores:           GitIgnoreFile::empty(),
		progress:               None,
		start_tracking_matcher: settings.auto_track.as_ref(),
		force_tracking_matcher: &nothing,
		max_new_file_size:      settings.max_new_file_size,
	};
	// jj-lib leaves these paths out of `@` and only counts them; jj's CLI
	// prints them. Each is returned to the caller.
	let (new_tree, stats) = locked_workspace
		.locked_wc()
		.snapshot(&options)
		.await
		.map_err(|err| Error::backend("jj snapshot", err))?;
	let skipped = skipped_paths(&root, stats);
	if !record {
		// Taken only to learn the left-out paths: the working copy's lock is
		// released without saving its state, and `@` is not rewritten.
		return Ok((repo, skipped));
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

/// The skipped paths `files` selects (every one when it is empty), as the
/// status and diff readers select changes. A directory left out whole is
/// also selected by a path inside it, as git selects an untracked
/// directory.
fn skipped_for(skipped: Vec<SkippedPath>, files: &[String]) -> Vec<SkippedPath> {
	skipped
		.into_iter()
		.filter(|skipped| {
			let path = skipped.path.trim_end_matches('/');
			let is_dir = skipped.path.ends_with('/');
			files.is_empty()
				|| files.iter().any(|file| {
					let file = file.trim_matches('/');
					matches_path(path, file) || (is_dir && matches_path(file, path))
				})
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
		.parent_tree(repo.index())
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

async fn tree_entries(
	tree: &MergedTree,
	context: &'static str,
) -> Result<BTreeMap<RepoPathBuf, MergedTreeValue>> {
	tree
		.entries()
		.map(|(path, value)| value.map(|value| (path, value)))
		.try_collect()
		.await
		.map_err(|err| Error::backend(context, err))
}

/// RFC 3339 with whole seconds, or milliseconds when non-zero.
fn rfc3339(
	timestamp: jj_lib::backend::Timestamp,
) -> std::result::Result<String, jj_lib::backend::TimestampOutOfRange> {
	let format = if timestamp.timestamp.0.rem_euclid(1000) == 0 {
		"%Y-%m-%dT%H:%M:%S%:z"
	} else {
		"%Y-%m-%dT%H:%M:%S%.3f%:z"
	};
	Ok(timestamp.to_zoned()?.strftime(format).to_string())
}

async fn collect_changes(
	before_tree: &MergedTree,
	after_tree: &MergedTree,
	copies: &CopyRecords,
	files: &[String],
	context: &'static str,
) -> Result<Vec<TreeChange>> {
	let before = tree_entries(before_tree, context).await?;
	let after = tree_entries(after_tree, context).await?;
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
			skipped: false,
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

	fn configured_user(
		jj_config: Option<OsString>,
		config_home: &Path,
		home: &Path,
	) -> (String, String) {
		let paths = user_config_paths(jj_config, Some(config_home.into()), Some(home.into()));
		let settings = UserSettings::from_config_and_home_dir(user_config(&paths), None).unwrap();
		(settings.user_name().to_owned(), settings.user_email().to_owned())
	}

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
			.block_on(Workspace::init_internal_git(
				&settings,
				&root,
				jj_lib::ref_name::WorkspaceName::DEFAULT,
				gix::hash::Kind::Sha1,
			))
			.unwrap();
		fs::write(root.join("alpha.txt"), "one\n").unwrap();
		let mut workspace = DefaultWorkspaceLoaderFactory
			.create(&root)
			.and_then(|loader| {
				loader.load(&settings, &default_backend_factories(), &default_working_copy_factories())
			})
			.unwrap();
		let snapshot = runtime.block_on(async {
			let repo = workspace.repo_loader().load_at_head(None).await.unwrap();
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
			.block_on(Workspace::init_internal_git(
				&settings,
				root,
				jj_lib::ref_name::WorkspaceName::DEFAULT,
				gix::hash::Kind::Sha1,
			))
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

	impl Skip {
		/// The path as the caller must get it back.
		const fn shown(self) -> &'static str {
			match self {
				#[cfg(target_os = "linux")]
				Self::NotUtf8 => "x\u{FFFD}",
				Self::TooLarge => "big.bin",
			}
		}
	}

	/// A jj workspace, made without the jj CLI, whose working copy holds
	/// `alpha.txt` and, with `skip`, the path it names; after one snapshot,
	/// which takes `alpha.txt` into `@` and leaves that path out.
	fn skipping_workspace(skip: Option<Skip>) -> (tempfile::TempDir, crate::Repo) {
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\n").unwrap();
		match skip {
			None => {},
			#[cfg(target_os = "linux")]
			Some(Skip::NotUtf8) => {
				use std::os::unix::ffi::OsStrExt;
				fs::write(temp.path().join(std::ffi::OsStr::from_bytes(b"x\xfd")), "new\n").unwrap();
			},
			Some(Skip::TooLarge) => {
				fs::write(temp.path().join("big.bin"), vec![b'a'; 1024 * 1024 + 1]).unwrap();
			},
		}
		let repo = crate::detect(temp.path()).unwrap().unwrap();
		assert_eq!(repo.kind(), crate::VcsKind::Jj);
		let patch = repo.uncommitted_diff(&[]).unwrap().value;
		assert!(
			patch.contains("diff --git a/alpha.txt b/alpha.txt"),
			"the snapshot took no change: {patch}"
		);
		(temp, repo)
	}

	/// Status shows the left-out path as untracked, as `git status` shows an
	/// untracked file, after the change the snapshot took. The control: the
	/// same workspace without that path.
	fn status_shows_the_skipped_path(skip: Skip) {
		let (_c, control) = skipping_workspace(None);
		assert_eq!(
			control.status_porcelain(&StatusOptions::default()).unwrap(),
			"A  alpha.txt\n",
			"control"
		);
		let (_t, repo) = skipping_workspace(Some(skip));
		assert_eq!(
			repo.status_porcelain(&StatusOptions::default()).unwrap(),
			format!("A  alpha.txt\n?? {}\n", skip.shown())
		);
	}

	/// The status counts take the left-out path as untracked, beside the
	/// file the snapshot added.
	fn status_summary_counts_the_skipped_path(skip: Skip) {
		let (_c, control) = skipping_workspace(None);
		assert_eq!(
			control.status_summary().unwrap(),
			StatusSummary { untracked: 1, ..StatusSummary::default() },
			"control"
		);
		let (_t, repo) = skipping_workspace(Some(skip));
		assert_eq!(repo.status_summary().unwrap(), StatusSummary {
			untracked: 2,
			..StatusSummary::default()
		});
	}

	/// The untracked list is the left-out path: jj snapshots every other
	/// path into `@`.
	fn untracked_list_is_the_skipped_path(skip: Skip) {
		let (_c, control) = skipping_workspace(None);
		assert_eq!(control.ls_files(true, true).unwrap(), Vec::<String>::new(), "control");
		let (_t, repo) = skipping_workspace(Some(skip));
		assert_eq!(repo.ls_files(true, true).unwrap(), vec![skip.shown().to_owned()]);
	}

	/// The workspace at `root`, loaded as the readers load it, with a runtime
	/// to drive jj-lib on.
	fn load_workspace(root: &Path) -> (Workspace, tokio::runtime::Runtime) {
		let settings = user_settings().unwrap();
		let workspace = DefaultWorkspaceLoaderFactory
			.create(root)
			.and_then(|loader| {
				loader.load(&settings, &default_backend_factories(), &default_working_copy_factories())
			})
			.unwrap();
		let runtime = tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.unwrap();
		(workspace, runtime)
	}

	/// The id of `@` as recorded at the operation head.
	fn recorded_wc_commit(root: &Path) -> CommitId {
		let (workspace, runtime) = load_workspace(root);
		runtime.block_on(async {
			let repo = workspace.repo_loader().load_at_head(None).await.unwrap();
			repo
				.view()
				.get_wc_commit_id(workspace.workspace_name())
				.unwrap()
				.clone()
		})
	}

	/// Give `@` the tree of `earlier` in an operation the working copy is not
	/// updated to, as `jj restore --into` run from another workspace does:
	/// the working copy is then stale.
	fn make_working_copy_stale(root: &Path, earlier: &CommitId) {
		let (workspace, runtime) = load_workspace(root);
		runtime.block_on(async {
			let repo = workspace.repo_loader().load_at_head(None).await.unwrap();
			let name = workspace.workspace_name().to_owned();
			let wc_id = repo.view().get_wc_commit_id(&name).unwrap().clone();
			let wc = repo.store().get_commit_async(&wc_id).await.unwrap();
			let tree = repo.store().get_commit_async(earlier).await.unwrap().tree();
			let mut transaction = repo.start_transaction();
			let rewritten = transaction
				.repo_mut()
				.rewrite_commit(&wc)
				.set_tree(tree)
				.write()
				.await
				.unwrap();
			transaction
				.repo_mut()
				.set_wc_commit(name, rewritten.id().clone())
				.unwrap();
			transaction.repo_mut().rebase_descendants().await.unwrap();
			transaction
				.commit("make the working copy stale")
				.await
				.unwrap();
		});
	}

	/// A stale working copy (`@` changed by an operation the working copy
	/// was not updated to) cannot be snapshotted. Status, the status counts
	/// and the untracked list still read the recorded `@`. The control: a
	/// diff, which takes a snapshot, refuses the stale working copy.
	#[test]
	fn status_reads_a_stale_working_copy_from_the_recorded_commit() {
		let (temp, repo) = skipping_workspace(Some(Skip::TooLarge));
		let earlier = recorded_wc_commit(temp.path());
		fs::write(temp.path().join("beta.txt"), "two\n").unwrap();
		repo.uncommitted_diff(&[]).unwrap();
		make_working_copy_stale(temp.path(), &earlier);
		let refused = repo
			.uncommitted_diff(&[])
			.map(|_| ())
			.unwrap_err()
			.to_string();
		assert!(refused.contains("stale"), "control: the working copy is not stale: {refused}");
		assert_eq!(repo.status_porcelain(&StatusOptions::default()).unwrap(), "A  alpha.txt\n");
		assert_eq!(repo.status_summary().unwrap(), StatusSummary {
			untracked: 1,
			..StatusSummary::default()
		});
		assert_eq!(repo.ls_files(true, true).unwrap(), Vec::<String>::new());
	}

	/// Record a snapshot of the working copy at `root` in `@` as jj's own
	/// snapshot does with `max_new_file_size` and `auto_track` (what the jj CLI
	/// reads from `snapshot.max-new-file-size` and `snapshot.auto-track`),
	/// without the jj CLI, which a test host may lack.
	fn record_like_jj(
		root: &Path,
		max_new_file_size: u64,
		auto_track: &dyn jj_lib::matchers::Matcher,
	) {
		let (mut workspace, runtime) = load_workspace(root);
		runtime.block_on(async {
			let repo = workspace.repo_loader().load_at_head(None).await.unwrap();
			let name = workspace.workspace_name().to_owned();
			let wc_id = repo.view().get_wc_commit_id(&name).unwrap().clone();
			let wc = repo.store().get_commit_async(&wc_id).await.unwrap();
			let mut locked = workspace.start_working_copy_mutation().await.unwrap();
			let nothing = NothingMatcher;
			let options = SnapshotOptions {
				base_ignores: GitIgnoreFile::empty(),
				progress: None,
				start_tracking_matcher: auto_track,
				force_tracking_matcher: &nothing,
				max_new_file_size,
			};
			let (tree, _) = locked.locked_wc().snapshot(&options).await.unwrap();
			let mut transaction = repo.start_transaction();
			let rewritten = transaction
				.repo_mut()
				.rewrite_commit(&wc)
				.set_tree(tree)
				.write()
				.await
				.unwrap();
			transaction
				.repo_mut()
				.set_wc_commit(name, rewritten.id().clone())
				.unwrap();
			transaction.repo_mut().rebase_descendants().await.unwrap();
			let repo = transaction.commit("snapshot working copy").await.unwrap();
			locked.finish(repo.op_id().clone()).await.unwrap();
		});
	}

	/// The environment variable that names what a settings row's inner test
	/// checks; the inner test does nothing without it.
	const SETTING_ROW: &str = "OMP_VCS_JJ_SETTING_ROW";

	/// Run the ignored test `name` in a new process of this test binary, with
	/// `JJ_CONFIG` naming a file that holds `config` and [`SETTING_ROW`] set to
	/// `row`: the setting reaches the readers without a change to this
	/// process's environment, which other tests read at the same time. The
	/// control: the inner test ran, once, and printed its mark.
	fn run_with_jj_config(name: &str, config: &str, row: &str) {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("config.toml");
		fs::write(&path, config).unwrap();
		let output = Command::new(std::env::current_exe().unwrap())
			.args(crate::test_common::KEEP_ENV)
			.args([name, "--exact", "--ignored", "--nocapture", "--test-threads=1"])
			.env("JJ_CONFIG", &path)
			.env(SETTING_ROW, row)
			.output()
			.unwrap();
		let stdout = String::from_utf8_lossy(&output.stdout);
		let stderr = String::from_utf8_lossy(&output.stderr);
		assert!(output.status.success(), "{name} failed:\n{stdout}\n{stderr}");
		assert!(
			stdout.contains("1 passed") && stdout.contains(&format!("setting row ran: {row}")),
			"control: {name} did not run:\n{stdout}\n{stderr}"
		);
	}

	/// A jj snapshot under `snapshot.max-new-file-size = "1KiB"` leaves a new
	/// 4 KiB file out of `@`. Status names it, as it names a file over the
	/// default 1 MiB. The control: the recorded `@` holds `alpha.txt` and not
	/// that file.
	#[test]
	fn status_names_a_new_file_over_the_size_setting() {
		run_with_jj_config(
			"jj::ops::tests::size_setting_row",
			"[snapshot]\nmax-new-file-size = \"1KiB\"\n",
			"size",
		);
	}

	#[test]
	#[ignore = "run by status_names_a_new_file_over_the_size_setting, with JJ_CONFIG set"]
	fn size_setting_row() {
		let Some(row) = std::env::var_os(SETTING_ROW) else {
			return;
		};
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\n").unwrap();
		fs::write(temp.path().join("mid.bin"), vec![b'a'; 4096]).unwrap();
		record_like_jj(temp.path(), 1024, &jj_lib::matchers::EverythingMatcher);
		let workspace = JjWorkspace::require(temp.path()).unwrap();
		assert_eq!(workspace.ls_files(false).unwrap(), vec!["alpha.txt"], "control: the recorded @");
		assert_eq!(
			workspace
				.status_porcelain(&StatusOptions::default())
				.unwrap(),
			"A  alpha.txt\n?? mid.bin\n"
		);
		println!("setting row ran: {}", row.to_string_lossy());
	}

	/// A jj snapshot under `snapshot.auto-track = "none()"` takes no new file
	/// into `@`. Status names the new file as untracked, as `jj status` does.
	/// The control: the recorded `@` holds nothing.
	#[test]
	fn status_names_a_new_file_auto_track_leaves_out() {
		run_with_jj_config(
			"jj::ops::tests::auto_track_setting_row",
			"[snapshot]\nauto-track = \"none()\"\n",
			"auto-track",
		);
	}

	#[test]
	#[ignore = "run by status_names_a_new_file_auto_track_leaves_out, with JJ_CONFIG set"]
	fn auto_track_setting_row() {
		let Some(row) = std::env::var_os(SETTING_ROW) else {
			return;
		};
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\n").unwrap();
		record_like_jj(temp.path(), 1024 * 1024, &NothingMatcher);
		let workspace = JjWorkspace::require(temp.path()).unwrap();
		assert_eq!(
			workspace.ls_files(false).unwrap(),
			Vec::<String>::new(),
			"control: the recorded @"
		);
		assert_eq!(
			workspace
				.status_porcelain(&StatusOptions::default())
				.unwrap(),
			"?? alpha.txt\n"
		);
		println!("setting row ran: {}", row.to_string_lossy());
	}

	/// A value jj cannot read in either setting is refused, as the jj CLI
	/// refuses it, with an error that names the setting: a default in its
	/// place would leave a path out of the status again. The control: the
	/// same workspace reads with a valid value.
	#[test]
	fn status_refuses_a_malformed_snapshot_setting() {
		run_with_jj_config(
			"jj::ops::tests::malformed_setting_row",
			"[snapshot]\nmax-new-file-size = \"lots\"\n",
			"snapshot.max-new-file-size",
		);
		run_with_jj_config(
			"jj::ops::tests::malformed_setting_row",
			"[snapshot]\nauto-track = \"all(\"\n",
			"snapshot.auto-track",
		);
		run_with_jj_config(
			"jj::ops::tests::malformed_setting_row",
			"fileset-aliases = 3\n",
			"fileset-aliases",
		);
	}

	#[test]
	#[ignore = "run by status_refuses_a_malformed_snapshot_setting, with JJ_CONFIG set"]
	fn malformed_setting_row() {
		let Some(row) = std::env::var_os(SETTING_ROW) else {
			return;
		};
		let setting = row.to_string_lossy().into_owned();
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\n").unwrap();
		record_like_jj(temp.path(), 1024 * 1024, &jj_lib::matchers::EverythingMatcher);
		let workspace = JjWorkspace::require(temp.path()).unwrap();
		assert_eq!(
			workspace.ls_files(false).unwrap(),
			vec!["alpha.txt"],
			"control: the workspace reads"
		);
		let refused = workspace
			.status_porcelain(&StatusOptions::default())
			.map_err(|err| err.to_string());
		assert!(
			refused.as_ref().is_err_and(|err| err.contains(&setting)),
			"a status read under a malformed {setting} gave {refused:?}"
		);
		println!("setting row ran: {setting}");
	}

	/// Under `snapshot.max-new-file-size = 0`, which the jj CLI reads as no
	/// limit, a diff read takes every new file into `@`, one over the default
	/// 1 MiB too, as `jj diff` does. The control: `@` held nothing before the
	/// read.
	#[test]
	fn a_diff_read_under_a_size_setting_of_zero_records_every_new_file() {
		run_with_jj_config(
			"jj::ops::tests::zero_size_setting_row",
			"[snapshot]\nmax-new-file-size = 0\n",
			"zero size",
		);
	}

	#[test]
	#[ignore = "run by a_diff_read_under_a_size_setting_of_zero_records_every_new_file, with \
	            JJ_CONFIG set"]
	fn zero_size_setting_row() {
		let Some(row) = std::env::var_os(SETTING_ROW) else {
			return;
		};
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\n").unwrap();
		fs::write(temp.path().join("big.bin"), vec![b'a'; 1024 * 1024 + 1]).unwrap();
		let workspace = JjWorkspace::require(temp.path()).unwrap();
		assert_eq!(
			workspace.ls_files(false).unwrap(),
			Vec::<String>::new(),
			"control: @ before the read"
		);
		let _ = workspace.diff_text(&[], true).unwrap();
		assert_eq!(workspace.ls_files(false).unwrap(), vec!["alpha.txt", "big.bin"]);
		println!("setting row ran: {}", row.to_string_lossy());
	}

	/// An auto-track that names an alias from the user's `fileset-aliases` is
	/// read with that alias, as the jj CLI reads it: a new file the alias
	/// leaves out of `@` is named as untracked. The control: the recorded `@`
	/// holds the file the alias takes.
	#[test]
	fn status_reads_an_auto_track_that_uses_a_fileset_alias() {
		run_with_jj_config(
			"jj::ops::tests::alias_setting_row",
			"[fileset-aliases]\n\"mine()\" = \"alpha.txt\"\n\n[snapshot]\nauto-track = \"mine()\"\n",
			"alias",
		);
	}

	#[test]
	#[ignore = "run by status_reads_an_auto_track_that_uses_a_fileset_alias, with JJ_CONFIG set"]
	fn alias_setting_row() {
		let Some(row) = std::env::var_os(SETTING_ROW) else {
			return;
		};
		let temp = tempfile::tempdir().unwrap();
		init_internal_jj(temp.path());
		fs::write(temp.path().join("alpha.txt"), "one\n").unwrap();
		fs::write(temp.path().join("data.bin"), "two\n").unwrap();
		let mine = [jj_lib::repo_path::RepoPath::from_internal_string("alpha.txt").unwrap()];
		record_like_jj(temp.path(), 1024 * 1024, &jj_lib::matchers::FilesMatcher::new(mine));
		let workspace = JjWorkspace::require(temp.path()).unwrap();
		assert_eq!(workspace.ls_files(false).unwrap(), vec!["alpha.txt"], "control: the recorded @");
		assert_eq!(
			workspace
				.status_porcelain(&StatusOptions::default())
				.unwrap(),
			"A  alpha.txt\n?? data.bin\n"
		);
		println!("setting row ran: {}", row.to_string_lossy());
	}

	/// Status, the status counts and the untracked list read the working copy
	/// without writing to the repository: `@` and the operation log stay as
	/// they were, so a read rewrites no commit and tracks no file. The
	/// control: a diff, which takes a snapshot, writes an operation for the
	/// same change.
	#[test]
	fn status_reads_leave_the_operation_log_as_it_was() {
		let (temp, repo) = skipping_workspace(Some(Skip::TooLarge));
		fs::write(temp.path().join("beta.txt"), "two\n").unwrap();
		let heads = || {
			fs::read_dir(temp.path().join(".jj/repo/op_heads/heads"))
				.unwrap()
				.map(|entry| entry.unwrap().file_name())
				.collect::<BTreeSet<_>>()
		};
		let before = heads();
		repo.status_porcelain(&StatusOptions::default()).unwrap();
		repo.status_summary().unwrap();
		repo.ls_files(true, true).unwrap();
		assert_eq!(heads(), before, "a status read wrote an operation");
		repo.uncommitted_diff(&[]).unwrap();
		assert_ne!(heads(), before, "control: a diff's snapshot wrote no operation");
	}

	/// The left-out path, as the diff readers return it beside their value.
	fn skipped_path(skip: Skip) -> SkippedPath {
		let reason = match skip {
			#[cfg(target_os = "linux")]
			Skip::NotUtf8 => SkipReason::NotUtf8,
			Skip::TooLarge => SkipReason::TooLarge { size: 1024 * 1024 + 1, limit: 1024 * 1024 },
		};
		SkippedPath { path: skip.shown().to_owned(), reason }
	}

	/// The patch and the uncommitted diff return the left-out path beside
	/// the change the snapshot took. The control: the same workspace without
	/// that path returns none.
	fn diffs_return_the_skipped_path(skip: Skip) {
		let (_c, control) = skipping_workspace(None);
		assert_eq!(
			control
				.diff_text(&crate::DiffOptions::default())
				.unwrap()
				.skipped,
			vec![]
		);
		assert_eq!(control.uncommitted_diff(&[]).unwrap().skipped, vec![], "control");
		let (_t, repo) = skipping_workspace(Some(skip));
		for diff in [
			repo.diff_text(&crate::DiffOptions::default()).unwrap(),
			repo.uncommitted_diff(&[]).unwrap(),
		] {
			assert!(diff.value.contains("diff --git a/alpha.txt b/alpha.txt"), "{}", diff.value);
			assert_eq!(diff.skipped, vec![skipped_path(skip)]);
		}
	}

	/// The changed list returns the left-out path; a call scoped to another
	/// file returns none, as the call selects only what it names.
	fn changed_files_return_the_skipped_path(skip: Skip) {
		let (_t, repo) = skipping_workspace(Some(skip));
		let changed = repo.changed_files(&crate::DiffOptions::default()).unwrap();
		assert_eq!(changed.value, vec!["alpha.txt"]);
		assert_eq!(changed.skipped, vec![skipped_path(skip)]);
		let scoped = crate::DiffOptions { files: vec!["alpha.txt".to_owned()], ..Default::default() };
		let changed = repo.changed_files(&scoped).unwrap();
		assert_eq!(changed.value, vec!["alpha.txt"]);
		assert_eq!(changed.skipped, vec![], "control: a call scoped to alpha.txt");
	}

	/// The line counts return the left-out path; a call scoped to another
	/// file returns none, as the call selects only what it names.
	fn numstat_returns_the_skipped_path(skip: Skip) {
		let (_t, repo) = skipping_workspace(Some(skip));
		let alpha = vec![NumstatEntry {
			path:    "alpha.txt".to_owned(),
			added:   Some(1),
			removed: Some(0),
			skipped: false,
		}];
		let counts = repo.numstat(&crate::DiffOptions::default()).unwrap();
		assert_eq!(counts.value, alpha);
		assert_eq!(counts.skipped, vec![skipped_path(skip)]);
		let scoped = crate::DiffOptions { files: vec!["alpha.txt".to_owned()], ..Default::default() };
		let counts = repo.numstat(&scoped).unwrap();
		assert_eq!(counts.value, alpha);
		assert_eq!(counts.skipped, vec![], "control: a call scoped to alpha.txt");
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

		/// A status scoped to a path inside a directory the snapshot left out
		/// shows that directory, as a status scoped to a path inside an
		/// untracked directory does in git. The control: a status scoped to
		/// alpha.txt shows alpha.txt alone.
		#[test]
		fn status_scoped_inside_a_skipped_directory() {
			use std::os::unix::ffi::OsStrExt;

			use crate::StatusOptions;
			let (temp, repo) = super::skipping_workspace(None);
			let dir = temp.path().join(std::ffi::OsStr::from_bytes(b"x\xfd"));
			std::fs::create_dir(&dir).unwrap();
			std::fs::write(dir.join("child.txt"), "new\n").unwrap();
			let scoped = |path: &str| StatusOptions {
				pathspecs: vec![path.to_owned()],
				..StatusOptions::default()
			};
			assert_eq!(
				repo.status_porcelain(&scoped("alpha.txt")).unwrap(),
				"A  alpha.txt\n",
				"control"
			);
			assert_eq!(
				repo
					.status_porcelain(&scoped("x\u{FFFD}/child.txt"))
					.unwrap(),
				"?? x\u{FFFD}/\n"
			);
		}

		#[test]
		fn diffs() {
			super::diffs_return_the_skipped_path(Skip::NotUtf8);
		}

		#[test]
		fn changed_files() {
			super::changed_files_return_the_skipped_path(Skip::NotUtf8);
		}

		#[test]
		fn numstat() {
			super::numstat_returns_the_skipped_path(Skip::NotUtf8);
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
		fn diffs() {
			super::diffs_return_the_skipped_path(Skip::TooLarge);
		}

		#[test]
		fn changed_files() {
			super::changed_files_return_the_skipped_path(Skip::TooLarge);
		}

		#[test]
		fn numstat() {
			super::numstat_returns_the_skipped_path(Skip::TooLarge);
		}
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
			skipped: false,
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
			skipped: false,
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
}
