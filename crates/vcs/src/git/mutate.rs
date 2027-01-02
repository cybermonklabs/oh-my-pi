//! In-process local Git mutations.

use std::{
	borrow::Cow,
	cell::Cell,
	collections::{BTreeMap, BTreeSet, HashSet},
	ffi::{OsStr, OsString},
	fs,
	io::{self, Read, Write},
	path::{Path, PathBuf},
	process::{Command, Stdio},
	sync::{Arc, Condvar, Mutex, PoisonError},
};

use gix::bstr::{BString, ByteSlice};

use super::{
	GitRepo,
	filter::WorktreeFilter,
	normalize_path,
	open::{
		load_index_at, load_index_or_empty, load_index_or_head, lock_index, status_with_fresh_index,
		status_with_index, write_index_to_lock,
	},
	patch::{worktree_leaf, write_worktree_blob},
	read::literal_pathspec,
};
use crate::{
	error::{Error, Result},
	types::{
		CleanOptions, CommitAuthor, CommitOptions, DetachGitDirResult, ResetMode, RestoreOptions,
		WorktreeAddOptions, WorktreeAddResult, WorktreeClone,
	},
};

const INDEX_WRITE: gix::index::write::Options = gix::index::write::Options {
	extensions: gix::index::write::Extensions::None,
	skip_hash:  false,
};

enum CloneAttemptError {
	Unavailable(String),
	Other(Error),
}

impl From<Error> for CloneAttemptError {
	fn from(err: Error) -> Self {
		Self::Other(err)
	}
}

impl From<io::Error> for CloneAttemptError {
	fn from(err: io::Error) -> Self {
		Self::from(Error::from(err))
	}
}

/// Apply a ref update, synthesizing a committer for the reflog entry when no
/// identity is configured. Reflog lines require a signature, but git never
/// fails branch/reset/stash ref updates over missing identity — only
/// `git commit` demands one — so parity requires a fallback here.
pub(crate) fn update_reference(
	repo: &gix::Repository,
	op: &'static str,
	name: &str,
	id: gix::hash::ObjectId,
	expected: gix::refs::transaction::PreviousValue,
	message: &str,
	force_create_reflog: bool,
) -> Result<()> {
	let name: gix::refs::FullName = name.try_into().map_err(|err| Error::backend(op, err))?;
	let edit = gix::refs::transaction::RefEdit {
		change: gix::refs::transaction::Change::Update {
			log: gix::refs::transaction::LogChange {
				mode: gix::refs::transaction::RefLog::AndReference,
				force_create_reflog,
				message: message.into(),
			},
			expected,
			new: gix::refs::Target::Object(id),
		},
		name,
		deref: false,
	};
	let now;
	let committer = if let Some(signature) = repo
		.committer()
		.transpose()
		.map_err(|err| Error::backend(op, err))?
	{
		signature
	} else {
		now = format!(
			"{} +0000",
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.map_or(0, |elapsed| elapsed.as_secs())
		);
		gix::actor::SignatureRef { name: "omp".into(), email: "omp@localhost".into(), time: &now }
	};
	repo
		.edit_references_as(Some(edit), Some(committer))
		.map_err(|err| Error::backend(op, err))?;
	Ok(())
}

/// Translate a lost compare-and-swap on HEAD into [`Error::HeadMoved`], the
/// failure [`CommitOptions::expected_head`] documents. Returns `None` for
/// reference errors that are not precondition failures (locks, IO, name
/// validation), which stay backend errors.
///
/// `expected` is the commit the update started from. `actual` is the value that
/// broke the swap; a reference that disappeared leaves it `None`, the same way
/// an unborn HEAD is reported.
fn head_moved_at_commit(expected: Option<gix::hash::ObjectId>, err: &gix::Error) -> Option<Error> {
	use gix::refs::file::transaction::prepare::{MustNotExist, ReferenceOutOfDate};
	let actual = if let Some(ReferenceOutOfDate { actual, .. }) = err.downcast_any_ref() {
		match actual {
			gix::refs::Target::Object(id) => Some(id.to_hex().to_string()),
			gix::refs::Target::Symbolic(_) => None,
		}
	} else if let Some(MustNotExist { actual: gix::refs::Target::Object(id), .. }) =
		err.downcast_any_ref()
	{
		Some(id.to_hex().to_string())
	} else if is_missing_reference(err) {
		None
	} else {
		return None;
	};
	Some(Error::HeadMoved { expected: commit_head_label(expected), actual })
}

/// A must-exist precondition failed: gix reports it as a not-found message,
/// unlike filesystem not-found errors, which carry an I/O error.
fn is_missing_reference(err: &gix::Error) -> bool {
	err.classify().any(|classification| {
		classification.class() == gix::error::Class::NotFound && classification.io_kind().is_none()
	})
}

fn commit_head_label(head: Option<gix::ObjectId>) -> String {
	head.map_or_else(|| "(unborn)".into(), |id| id.to_hex().to_string())
}

impl GitRepo {
	/// Stage worktree files, or every change when `files` is empty.
	///
	/// Empty `files` matches `git add -A`: refresh tracked paths and add
	/// untracked files that survive the standard ignore stack (nested
	/// `.gitignore`, exclude files). Content goes through the worktree-to-git
	/// filter pipeline (`.gitattributes` `text`/`eol`, `core.autocrlf`, clean
	/// drivers) so the index blob matches what `git add` would store — a
	/// `*.cmd text eol=crlf` file stages as LF even though the checkout is
	/// CRLF. When `core.precomposeUnicode` is set,
	/// a worktree path that is a unicode-composition equivalent of an
	/// existing index path (macOS NFD dirent vs NFC index name) is stored
	/// under the index name. Unrelated names that share an inode (hardlinks)
	/// and distinct NFC/NFD files when precompose is off stay separate.
	pub fn stage_files(&self, files: &[String]) -> Result<()> {
		let repo = self.gix()?;
		let lock = lock_index(&repo, None)?;
		let mut index = load_index_or_head(&repo, "git add")?;
		// Whole seconds since the epoch before any file is stat'ed (see
		// `stage_one`).
		let staging_started = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map_or(0, |elapsed| elapsed.as_secs());
		let all = files.is_empty();
		let mut requested: BTreeSet<String> = files
			.iter()
			.map(|path| normalize_stage_path(path))
			.collect();
		if precompose_unicode_enabled(&repo) {
			requested = remap_composed_index_paths(self.root(), &index, requested);
		}
		let mut selected = collect_stage_paths(self, &requested, all)?;
		for entry in index.entries() {
			let path = entry.path(&index).to_str_lossy().into_owned();
			if (all
				|| requested
					.iter()
					.any(|wanted| stage_path_matches(&path, wanted)))
				&& fs::symlink_metadata(self.root().join(&path)).is_ok()
			{
				selected.insert(path);
			}
		}
		index.remove_entries(|_, path, _| {
			let path = path.to_str_lossy();
			(all
				|| requested
					.iter()
					.any(|wanted| stage_path_matches(&path, wanted)))
				&& !selected.contains(path.as_ref())
		});
		let (mut filter, filter_index) = repo
			.filter_pipeline(None)
			.map_err(|err| Error::backend("git add", err))?;
		// Hash every selected path first, then rewrite the index in one pass:
		// removing entries path by path rescans the whole index each time.
		let mut replaced = std::collections::HashSet::<BString>::new();
		let mut staged = Vec::new();
		for path in selected {
			match stage_one(self.root(), &mut filter, &filter_index, &path, staging_started)? {
				Staged::Entry(entry) => {
					replaced.insert(path.into());
					staged.push(entry);
				},
				Staged::Removed => {
					replaced.insert(path.into());
				},
				Staged::Kept => {},
			}
		}
		index.remove_entries(|_, path, _| replaced.contains(path));
		// A kept entry's stat as new as the old index is racy: only that
		// index's timestamp makes git re-check the file's content, and the
		// index written here is newer, so the stat is dropped to keep the
		// check (git smudges such entries when it writes an index).
		let racy_from = index.timestamp();
		for entry in index.entries_mut() {
			if entry.stat.is_racy(racy_from, Default::default()) {
				entry.stat = gix::index::entry::Stat::default();
			}
		}
		for entry in staged {
			index.dangerously_push_entry(
				entry.stat,
				entry.id,
				gix::index::entry::Flags::empty(),
				entry.mode,
				entry.path.as_bstr(),
			);
		}
		index.sort_entries();
		write_index_to_lock(&index, lock, INDEX_WRITE, "git add")?
			.commit()
			.map_err(|err| Error::backend("git add", err.error))?;
		Ok(())
	}

	/// Reset selected index entries to HEAD while preserving the worktree.
	pub fn unstage(&self, files: &[String]) -> Result<()> {
		let repo = self.gix()?;
		let head = head_tree(&repo)?;
		let head_index = index_for_tree(&repo, head.as_ref())?;
		let mut current = load_index_or_head(&repo, "git reset")?;
		copy_index_paths(&mut current, &head_index, files);
		current
			.write(INDEX_WRITE)
			.map_err(|err| Error::backend("git reset", err))
	}

	/// Create a commit and return its object id. With `commit.gpgSign` enabled
	/// the object is written by `git commit-tree -S` so Git runs the
	/// configured signer; a signer failure leaves HEAD unchanged.
	pub fn commit_create(&self, message: &str, options: &CommitOptions) -> Result<String> {
		self
			.commit_with_index(message, options, None)
			.map(|(id, _)| id)
	}

	/// Publish a private-index commit and its shared-index reconciliation.
	/// `selection` is the patch applied to the private index; overlapping
	/// staged edits are preserved and reported. A missing expected HEAD means
	/// the branch must be unborn.
	pub fn commit_reconciled(
		&self,
		message: &str,
		options: &CommitOptions,
		selection: &str,
	) -> Result<(String, Vec<String>)> {
		if options.index_path.is_none() || !options.files.is_empty() {
			return Err(Error::backend(
				"git commit",
				"reconciliation requires a complete private index",
			));
		}
		self.commit_with_index(message, options, Some(selection))
	}

	fn commit_with_index(
		&self,
		message: &str,
		options: &CommitOptions,
		reconcile: Option<&str>,
	) -> Result<(String, Vec<String>)> {
		let repo = self.gix_commit()?;
		// Git rejects a malformed value before doing any work; reading it as
		// `false` would silently write unsigned commits.
		let sign = repo
			.config_snapshot()
			.try_boolean("commit.gpgSign")
			.map_err(|err| Error::backend("git commit read commit.gpgSign", err))?
			.unwrap_or(false);
		let index_path = options.index_path.as_deref();
		// An alternate index that does not exist is a caller error, never a
		// silent fallback to the repository's index.
		let load_index = || match index_path {
			Some(path) => load_index_at(&repo, Some(path))?.ok_or_else(|| {
				Error::backend("git commit", format!("index file not found: {}", path.display()))
			}),
			None => load_index_or_head(&repo, "git commit"),
		};
		// Refuse unresolved stages before hooks or HEAD updates. Omitting
		// stages 1-3 while writing the tree deletes those paths from the
		// commit; `git commit` rejects them in prepare_index and does not
		// run hooks. A pathspec commit copies only the selected paths, so
		// conflicts elsewhere in the index must be caught here, not by
		// `write_index_tree`.
		let mut index = load_index()?;
		reject_unmerged_index(&index, "git commit")?;
		let selected_tree = (reconcile.is_some() && !options.no_verify)
			.then(|| write_index_tree(&repo, &index))
			.transpose()?;
		// Set when this commit's `git --exec-path` probe gave no answer: its
		// later hooks do not wait for git again.
		let exec_path_failed = Cell::new(false);
		let hook = |name: &str, args: &[&OsStr]| {
			run_commit_hook(self, &repo, name, args, options, &exec_path_failed)
		};
		if !options.no_verify {
			hook("pre-commit", &[])?;
			// The hook may have edited the index.
			index = load_index()?;
			reject_unmerged_index(&index, "git commit")?;
		}
		let old_commit = self.head_commit(&repo)?;
		if let Some(expected) = options.expected_head.as_deref() {
			let expected = self.commit_id(&repo, expected)?;
			if old_commit != Some(expected) {
				return Err(Error::HeadMoved {
					expected: commit_head_label(Some(expected)),
					actual:   old_commit.map(|id| id.to_hex().to_string()),
				});
			}
		} else if reconcile.is_some() && old_commit.is_some() {
			return Err(Error::HeadMoved {
				expected: commit_head_label(None),
				actual:   old_commit.map(|id| id.to_hex().to_string()),
			});
		}
		let tree = if options.files.is_empty() {
			write_index_tree(&repo, &index)?
		} else {
			let base = index_for_tree(
				&repo,
				old_commit
					.as_ref()
					.map(|id| commit_tree(&repo, id))
					.transpose()?
					.as_ref(),
			)?;
			let mut partial = base;
			copy_index_paths(&mut partial, &index, &options.files);
			write_index_tree(&repo, &partial)?
		};
		let (parents, inherited_author) = if options.amend {
			let id = old_commit
				.ok_or_else(|| Error::backend("git commit", "cannot amend an unborn HEAD"))?;
			let commit = repo
				.find_commit(id)
				.map_err(|err| Error::backend("git commit", err))?;
			let parents: Vec<gix::hash::ObjectId> =
				commit.parent_ids().map(|id| id.detach()).collect();
			let author = commit
				.author()
				.map_err(|err| Error::backend("git commit", err))?
				.to_owned()
				.map_err(|err| Error::backend("git commit", err))?;
			(parents, Some(author))
		} else {
			(old_commit.into_iter().collect(), None)
		};
		if !options.allow_empty {
			if let Some(parent) = parents.first() {
				if commit_tree(&repo, parent)? == tree {
					return Err(Error::backend("git commit", "nothing to commit, working tree clean"));
				}
			} else if tree == repo.empty_tree().id {
				return Err(Error::backend("git commit", "nothing to commit, working tree clean"));
			}
		}
		let committer = repo
			.committer()
			.ok_or_else(|| Error::backend("git commit", "committer identity is not configured"))?
			.map_err(|err| Error::backend("git commit", err))?;
		let override_author = options.author.as_ref().map(signature_for).transpose()?;
		let mut author_time = gix::date::parse::TimeBuf::default();
		let author = if let Some(author) = override_author.as_ref() {
			author.to_ref(&mut author_time)
		} else if let Some(author) = inherited_author.as_ref() {
			author.to_ref(&mut author_time)
		} else {
			repo
				.author()
				.ok_or_else(|| Error::backend("git commit", "author identity is not configured"))?
				.map_err(|err| Error::backend("git commit", err))?
		};
		// A commit with a hook session runs its hooks as `git commit -m` does
		// (`prepare-commit-msg`, `GIT_EDITOR=:`). Without a session the hooks
		// and message are as callers always saw them.
		let git_like = options.hook_session.is_some();
		// Not `.git/COMMIT_EDITMSG`: overlapping calls reread whichever message
		// landed last, so the hooks edit a private file and only it is read back.
		let message_file = CommitMessageFile::create(&self.info().git_dir, message)?;
		// Hooks that read `.git/COMMIT_EDITMSG` instead of `$1` still see this
		// message, as under `git commit`.
		let commit_editmsg = self.info().git_dir.join("COMMIT_EDITMSG");
		let _ = fs::write(&commit_editmsg, message);
		if git_like {
			// Git runs `prepare-commit-msg` even under `--no-verify`.
			hook("prepare-commit-msg", &[message_file.path.as_os_str(), OsStr::new("message")])?;
			// Under git `$1` is `COMMIT_EDITMSG`, so a later hook reading that
			// file sees this hook's edit.
			let _ = fs::copy(&message_file.path, &commit_editmsg);
		}
		if !options.no_verify {
			hook("commit-msg", &[message_file.path.as_os_str()])?;
		}
		let mut message = fs::read_to_string(&message_file.path)
			.map_err(|err| Error::backend("git commit read hook-edited message", err))?;
		if git_like {
			// Differs from git: it also treats a sign-off-only message as empty
			// and honours `commit.cleanup`; this checks for blanks only.
			if message
				.bytes()
				.all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
			{
				return Err(Error::backend(
					"git commit",
					"Aborting commit due to empty commit message.",
				));
			}
			// Git always ends the stored message with a newline, whatever a hook
			// did.
			if !message.ends_with('\n') {
				message.push('\n');
			}
			let _ = fs::write(&commit_editmsg, &message);
		}
		let id = if sign {
			sign_commit(self, &message, tree, &parents, author, committer)?
		} else {
			repo
				.new_commit_as(committer, author, message, tree, parents)
				.map_err(|err| Error::backend("git commit", err))?
				.id
		};
		let prepared_index = if let Some(selection) = reconcile {
			let hook_patch = match selected_tree {
				Some(selected) if selected != tree => {
					self.diff_tree(&selected.to_hex().to_string(), &tree.to_hex().to_string(), true)?
				},
				_ => String::new(),
			};
			Some(Self::prepare_commit_index(&repo, selection, &hook_patch, old_commit)?)
		} else {
			None
		};
		self.swap_head(
			&repo,
			id,
			old_commit,
			if options.amend {
				"commit (amend)"
			} else {
				"commit"
			},
		)?;
		let notes = if let Some((lock, mut notes)) = prepared_index {
			// As in Git, publish the written index after the ref swap succeeds.
			// A failed swap drops the lock and leaves the original index in place.
			if let Err(err) = lock.commit() {
				notes.push(format!(
					"Commit {id} was published, but the prepared shared index could not be installed \
					 ({}); inspect `git diff --cached` before committing again.",
					err.error
				));
			}
			notes
		} else {
			Vec::new()
		};
		let _ = hook("post-commit", &[]);
		Ok((id.to_hex().to_string(), notes))
	}

	/// The commit `HEAD` names, `None` while it is unborn. A reftable
	/// repository reads it under the commit deadline, not the render one.
	fn head_commit(&self, repo: &gix::Repository) -> Result<Option<gix::hash::ObjectId>> {
		if self.is_reftable() {
			return self
				.head_sha_within(super::cli::COMMAND_TIMEOUT)?
				.map(|sha| parse_object_id(&sha, "git commit read HEAD"))
				.transpose();
		}
		Ok(repo
			.head()
			.map_err(|err| Error::backend("git commit", err))?
			.try_peel_to_id()
			.map_err(|err| Error::backend("git commit", err))?
			.map(|id| id.detach()))
	}

	/// The commit object `rev` names.
	fn commit_id(&self, repo: &gix::Repository, rev: &str) -> Result<gix::hash::ObjectId> {
		if self.is_reftable() {
			let sha = self
				.resolve_ref_within(&format!("{rev}^{{commit}}"), super::cli::COMMAND_TIMEOUT)?
				.ok_or_else(|| Error::ObjectNotFound { spec: rev.to_owned() })?;
			return parse_object_id(&sha, "git commit resolve expected HEAD");
		}
		Ok(repo
			.rev_parse_single(rev)
			.map_err(|err| Error::backend("git commit resolve expected HEAD", err))?
			.detach())
	}

	/// The tree object `treeish` names.
	fn tree_id(&self, repo: &gix::Repository, treeish: &str) -> Result<gix::hash::ObjectId> {
		if !self.is_reftable() {
			return resolve_tree(repo, treeish);
		}
		let sha = self
			.resolve_ref_within(&format!("{treeish}^{{tree}}"), super::cli::COMMAND_TIMEOUT)?
			.ok_or_else(|| Error::ObjectNotFound { spec: treeish.to_owned() })?;
		parse_object_id(&sha, "git read-tree")
	}

	/// Move `HEAD` (through its branch) from `old` to `new`, failing with
	/// [`Error::HeadMoved`] when it no longer names `old`.
	fn swap_head(
		&self,
		repo: &gix::Repository,
		new: gix::hash::ObjectId,
		old: Option<gix::hash::ObjectId>,
		message: &str,
	) -> Result<()> {
		if self.is_reftable() {
			// The null id as the old value requires `HEAD` to be unborn.
			let old_value = old.unwrap_or_else(|| repo.object_hash().null());
			let args = vec![
				"update-ref".to_owned(),
				"-m".to_owned(),
				message.to_owned(),
				"HEAD".to_owned(),
				new.to_hex().to_string(),
				old_value.to_hex().to_string(),
			];
			let input = super::cli::SyncWrite { stdin: &[], env: &[] };
			let output =
				super::cli::run_sync_write(self.root(), &args, super::cli::COMMAND_TIMEOUT, &input)?;
			if output.exit_code == 0 {
				return Ok(());
			}
			// Only a lost swap moves HEAD; anything else keeps git's error.
			let actual = self.head_sha_within(super::cli::COMMAND_TIMEOUT)?;
			if actual != old.map(|id| id.to_hex().to_string()) {
				return Err(Error::HeadMoved { expected: commit_head_label(old), actual });
			}
			output.into_checked(&args)?;
			return Ok(());
		}
		let expected = old.map_or(gix::refs::transaction::PreviousValue::MustNotExist, |old| {
			gix::refs::transaction::PreviousValue::MustExistAndMatch(old.into())
		});
		let edit = repo.edit_reference(gix::refs::transaction::RefEdit {
			change: gix::refs::transaction::Change::Update {
				log: gix::refs::transaction::LogChange {
					mode:                gix::refs::transaction::RefLog::AndReference,
					force_create_reflog: false,
					message:             message.into(),
				},
				expected,
				new: gix::refs::Target::Object(new),
			},
			name:   "HEAD"
				.try_into()
				.map_err(|err| Error::backend("git commit", err))?,
			deref:  true,
		});
		if let Err(err) = edit {
			// HEAD moved after the check above, inside the hook/signing window:
			// the swap lost, which is the `HeadMoved` this option documents, not
			// a backend failure. Everything else keeps its backend error.
			if let Some(moved) = head_moved_at_commit(old, &err) {
				return Err(moved);
			}
			return Err(Error::backend("git commit", err));
		}
		Ok(())
	}

	/// Write a commit object for `tree` on top of `parents` without touching
	/// HEAD, the index, any ref, or the worktree (`git commit-tree`). No hooks
	/// run. Returns the new commit id.
	pub fn commit_tree(
		&self,
		tree: &str,
		parents: &[String],
		message: &str,
		author: Option<&CommitAuthor>,
	) -> Result<String> {
		let repo = self.gix()?;
		let tree = resolve_tree(&repo, tree)?;
		let parents = parents
			.iter()
			.map(|parent| resolve_commit(&repo, parent))
			.collect::<Result<Vec<_>>>()?;
		let committer = repo
			.committer()
			.ok_or_else(|| Error::backend("git commit-tree", "committer identity is not configured"))?
			.map_err(|err| Error::backend("git commit-tree", err))?;
		let override_author = author.map(signature_for).transpose()?;
		let mut author_time = gix::date::parse::TimeBuf::default();
		let author = if let Some(author) = override_author.as_ref() {
			author.to_ref(&mut author_time)
		} else {
			repo
				.author()
				.ok_or_else(|| Error::backend("git commit-tree", "author identity is not configured"))?
				.map_err(|err| Error::backend("git commit-tree", err))?
		};
		let commit = repo
			.new_commit_as(committer, author, message, tree, parents)
			.map_err(|err| Error::backend("git commit-tree", err))?;
		Ok(commit.id.to_hex().to_string())
	}

	/// Checkout a branch or detached revision without overwriting local changes.
	pub fn checkout(&self, rev: &str) -> Result<()> {
		let repo = self.gix()?;
		let (target, symbolic) = resolve_checkout_target(&repo, rev)?;
		checkout_tree(self, &repo, target, false)?;
		write_head(self.info().head_path.as_path(), symbolic.as_deref(), target)?;
		Ok(())
	}

	/// Create or force-move a local branch.
	pub fn create_branch(&self, name: &str, start: &str, force: bool) -> Result<()> {
		let repo = self.gix()?;
		let id = resolve_commit(&repo, start)?;
		let full = format!("refs/heads/{name}");
		if force && self.branch_is_checked_out(&full)? {
			return Err(Error::backend(
				"git branch",
				format!(
					"cannot force update the branch '{name}' checked out at '{}'",
					self.root().display()
				),
			));
		}
		let constraint = if force {
			gix::refs::transaction::PreviousValue::Any
		} else {
			gix::refs::transaction::PreviousValue::MustNotExist
		};
		// git's reflog tells a `-f` move apart from a creation.
		let exists = force
			&& repo
				.try_find_reference(&full)
				.map_err(|e| Error::backend("git branch", e))?
				.is_some();
		let message = if exists {
			format!("branch: Reset to {start}")
		} else {
			format!("branch: Created from {start}")
		};
		update_reference(&repo, "git branch", &full, id, constraint, &message, false)?;
		Ok(())
	}

	/// Delete a local branch, returning false for missing or unsafe deletion.
	pub fn delete_branch(&self, name: &str, force: bool) -> Result<bool> {
		let repo = self.gix()?;
		let full = format!("refs/heads/{name}");
		if self.branch_is_checked_out(&full)? {
			return Ok(false);
		}
		let Ok(mut reference) = repo.find_reference(&full) else {
			return Ok(false);
		};
		let id = match reference.peel_to_id() {
			Ok(id) => id.detach(),
			Err(_) => return Ok(false),
		};
		if !force {
			let Ok(head) = repo.head_commit() else {
				return Ok(false);
			};
			let mut walk = head
				.ancestors()
				.all()
				.map_err(|err| Error::backend("git branch", err))?;
			let merged = walk.any(|item| item.is_ok_and(|info| info.id == id));
			if !merged {
				return Ok(false);
			}
		}
		let edit = gix::refs::transaction::RefEdit {
			change: gix::refs::transaction::Change::Delete {
				expected: gix::refs::transaction::PreviousValue::MustExistAndMatch(id.into()),
				log:      gix::refs::transaction::RefLog::AndReference,
			},
			name:   full
				.try_into()
				.map_err(|err| Error::backend("git branch", err))?,
			deref:  false,
		};
		Ok(repo.edit_reference(edit).is_ok())
	}

	/// Create a branch at HEAD and switch to it without touching files.
	pub fn checkout_new_branch(&self, name: &str) -> Result<()> {
		self.create_branch(name, "HEAD", false)?;
		fs::write(&self.info().head_path, format!("ref: refs/heads/{name}\n"))?;
		Ok(())
	}

	/// Restore index and/or worktree paths from a selected source.
	pub fn restore(&self, options: &RestoreOptions) -> Result<()> {
		let repo = self.gix()?;
		let restore_worktree = options.worktree || !options.staged;
		let mut index = load_index_or_head(&repo, "git restore")?;
		if options.staged {
			let source = resolve_tree(&repo, options.source.as_deref().unwrap_or("HEAD"))?;
			let source_index = index_for_tree(&repo, Some(&source))?;
			copy_index_paths(&mut index, &source_index, &options.files);
			index
				.write(INDEX_WRITE)
				.map_err(|e| Error::backend("git restore", e))?;
		}
		if restore_worktree {
			let source_index = if let Some(source) = options.source.as_deref() {
				index_for_tree(&repo, Some(&resolve_tree(&repo, source)?))?
			} else {
				index
			};
			restore_index_paths(self.root(), &repo, &source_index, &options.files)?;
		}
		Ok(())
	}

	/// Write the checkout's uncommitted changes to tracked files as a stash
	/// commit, leaving the working tree, the index, and the stash list as they
	/// are. `None` when nothing is uncommitted. Git cannot record unmerged
	/// entries, so this fails mid-conflict.
	pub fn stash_create(&self) -> Result<Option<String>> {
		let create = ["stash", "create"].map(str::to_owned);
		let created = super::cli::run_sync(self.root(), &create, super::cli::COMMAND_TIMEOUT)?
			.into_checked(&create)?;
		let id = created.stdout.trim();
		Ok((!id.is_empty()).then(|| id.to_owned()))
	}

	/// Point `reference` at `id`, recording `message` on its reflog.
	pub fn record_ref(&self, reference: &str, id: &str, message: &str) -> Result<()> {
		let update =
			["update-ref", "--create-reflog", "-m", message, reference, id].map(str::to_owned);
		super::cli::run_sync(self.root(), &update, super::cli::COMMAND_TIMEOUT)?
			.into_checked(&update)?;
		Ok(())
	}

	/// Reset HEAD, index, and optionally the worktree to a target commit.
	pub fn reset(&self, mode: ResetMode, target: Option<&str>) -> Result<()> {
		let repo = self.gix()?;
		let id = resolve_commit(&repo, target.unwrap_or("HEAD"))?;
		if mode == ResetMode::Hard {
			checkout_tree(self, &repo, id, true)?;
		} else if mode == ResetMode::Mixed {
			self.read_tree(&id.to_hex().to_string(), None)?;
		}
		update_current_head(&repo, &self.info().head_path, id)?;
		Ok(())
	}

	/// Remove untracked files and directories according to ignore mode.
	pub fn clean(&self, options: &CleanOptions) -> Result<()> {
		self.clean_with(options, remove_existing)
	}

	/// [`Self::clean`], removing each entry with `remove`.
	fn clean_with(
		&self,
		options: &CleanOptions,
		remove: impl Fn(&Path) -> Result<()>,
	) -> Result<()> {
		// `.` (and `./`) normalize to "" and mean "everything", so they drop out
		// of the restriction set. A literally empty string is rejected the way
		// git rejects it instead of silently widening to the whole worktree.
		let mut paths = BTreeSet::new();
		for raw in &options.paths {
			if raw.is_empty() {
				return Err(Error::backend("git clean", "empty string is not a valid pathspec"));
			}
			let normalized = normalize_stage_path(raw);
			if !normalized.is_empty() {
				paths.insert(normalized);
			}
		}

		// Fresh open: the cached handle snapshots config, so a
		// `core.excludesFile` configured after first use would be missed and
		// its excluded files deleted.
		let repo = self.gix_fresh()?;
		let mut platform =
			status_with_index(&repo, "git clean", load_index_or_head(&repo, "git clean")?)?
				.untracked_files(gix::status::UntrackedFiles::Files);
		let emit_ignored = options.include_ignored || options.ignored_only;
		let for_deletion = if emit_ignored {
			gix::dir::walk::ForDeletionMode::FindNonBareRepositoriesInIgnoredDirectories
		} else {
			gix::dir::walk::ForDeletionMode::IgnoredDirectoriesCanHideNestedRepositories
		};
		platform = platform.dirwalk_options(|opts| {
			let opts = opts
				.emit_empty_directories(true)
				.for_deletion(Some(for_deletion));
			if emit_ignored {
				opts.emit_ignored(Some(gix::dir::walk::EmissionMode::Matching))
			} else {
				opts
			}
		});

		let iter = platform
			.into_index_worktree_iter(
				paths
					.iter()
					.map(|path| literal_pathspec(path).into_bytes().into()),
			)
			.map_err(|e| Error::backend("git clean", e))?;

		for item in iter {
			let item = item.map_err(|e| Error::backend("git clean", e))?;
			let gix::status::index_worktree::Item::DirectoryContents { entry, .. } = item else {
				continue;
			};
			if entry.disk_kind == Some(gix::dir::entry::Kind::Repository) {
				continue;
			}
			let wanted = if options.ignored_only {
				matches!(entry.status, gix::dir::entry::Status::Ignored(_))
			} else if options.include_ignored {
				entry.status == gix::dir::entry::Status::Untracked
					|| matches!(entry.status, gix::dir::entry::Status::Ignored(_))
			} else {
				entry.status == gix::dir::entry::Status::Untracked
			};
			if !wanted {
				continue;
			}
			let full = self.root().join(entry.rela_path.to_str_lossy().as_ref());
			remove(&full)?;
			prune_empty_parents(self.root(), full.parent(), &paths)?;
		}
		Ok(())
	}

	/// Replace an index file with the entries from `treeish`.
	pub fn read_tree(&self, treeish: &str, index_path: Option<&Path>) -> Result<()> {
		let repo = self.gix()?;
		let tree = resolve_tree(&repo, treeish)?;
		let mut index = repo
			.index_from_tree(&tree)
			.map_err(|e| Error::backend("git read-tree", e))?;
		if let Some(path) = index_path {
			index.set_path(path);
		}
		index
			.write(INDEX_WRITE)
			.map_err(|e| Error::backend("git read-tree", e))
	}

	/// Write bytes as a blob and return its full object id.
	pub fn write_blob(&self, bytes: &[u8]) -> Result<String> {
		self
			.gix_objects()?
			.write_blob(bytes)
			.map(|id| id.detach().to_hex().to_string())
			.map_err(|err| Error::backend("git write blob", err))
	}

	/// Seed a private index from `treeish`, retaining the shared index's
	/// sparse-checkout exclusions.
	///
	/// Hooks run against the private index; without skip-worktree bits they see
	/// excluded paths as deletions.
	pub fn read_tree_keeping_sparse(&self, treeish: &str, index_path: &Path) -> Result<()> {
		let repo = self.gix_objects()?;
		let tree = self.tree_id(&repo, treeish)?;
		let mut index = repo
			.index_from_tree(&tree)
			.map_err(|e| Error::backend("git read-tree", e))?;
		let shared = load_index_or_head(&repo, "git read-tree")?;
		mark_skipped_like(&mut index, &shared);
		index.set_path(index_path);
		index
			.write(INDEX_WRITE)
			.map_err(|e| Error::backend("git read-tree", e))
	}

	/// Write an index as a tree object and return its object id.
	pub fn write_tree(&self, index_path: Option<&Path>) -> Result<String> {
		let repo = self.gix()?;
		let index = match index_path {
			Some(path) => gix::index::File::at(path, repo.object_hash(), false, Default::default())
				.map_err(|e| Error::backend("git write-tree", e))?,
			None => repo
				.open_index()
				.map_err(|e| Error::backend("git write-tree", e))?,
		};
		Ok(write_index_tree(&repo, &index)?.to_hex().to_string())
	}

	/// Set one repository-local configuration value while preserving formatting.
	pub fn config_set(&self, key: &str, value: &str) -> Result<()> {
		set_config_file(&self.info().common_dir.join("config"), key, value)
	}

	/// Add a remote idempotently when its URL already matches.
	pub fn remote_add(&self, name: &str, url: &str) -> Result<()> {
		let key = format!("remote.{name}.url");
		let repo = self.gix()?;
		if let Some(existing) = repo.config_snapshot().string(&key) {
			let existing = existing.to_str_lossy();
			if existing == url {
				return Ok(());
			}
			return Err(Error::backend(
				"git remote add",
				format!("remote {name} already exists with URL {existing}, expected {url}"),
			));
		}
		self.config_set(&key, url)
	}

	/// Create a linked worktree and materialize its checkout.
	///
	/// The registration exists, locked as `git worktree add` locks it, before
	/// the first entry is written, and holds an add-in-progress marker the
	/// adding process keeps locked until the add finishes. Every failure
	/// removes the tree and the registration. An add that dies before it
	/// finishes (a signal, a timeout's kill) leaves its registration locked;
	/// a later add of the same path first empties the tree that add made and
	/// removes the registration, when it can tell both are still that add's
	/// ([`Self::worktree_reclaim_abandoned`]), and refuses otherwise.
	pub fn worktree_add(
		&self,
		path: &Path,
		ref_name: &str,
		options: WorktreeAddOptions,
	) -> Result<WorktreeAddResult> {
		let mut notes = self.worktree_reclaim_abandoned(path)?;
		let repo = self.gix()?;
		let id = resolve_commit(&repo, ref_name)?;
		// A link at the destination is the caller's. One that leads to no
		// directory (one to nothing, which `Path::exists` reads as absent) is
		// refused here, before anything is made, as git refuses it.
		let destination_is_link = is_symlink(path);
		if destination_is_link && !path.is_dir() {
			return Err(Error::backend(
				"git worktree add",
				format!("'{}' already exists and is not a directory", path.display()),
			));
		}
		// The directory a link there leads to is held from here on and read
		// for entries through that hold, so a failed add empties the very
		// directory it found empty, whatever takes its path later.
		let linked = if destination_is_link {
			LinkedDir::open(path)
		} else {
			None
		};
		let has_entries = match &linked {
			Some(linked) => !linked.is_empty()?,
			None => path.exists() && fs::read_dir(path)?.next().is_some(),
		};
		if has_entries {
			return Err(Error::backend(
				"git worktree add",
				"destination already exists and is not empty",
			));
		}
		if options.keep_changes {
			if !self.has_worktree() {
				return Err(Error::backend(
					"git worktree add",
					"keeping uncommitted changes needs a source work tree",
				));
			}
			let source_head = repo
				.head_id()
				.map_err(|e| Error::backend("git worktree add", e))?
				.detach();
			if source_head != id {
				return Err(Error::backend(
					"git worktree add",
					"keeping uncommitted changes requires the target to be the source HEAD",
				));
			}
		}
		let head = if options.detach {
			id.to_hex().to_string()
		} else {
			let full = if ref_name.starts_with("refs/heads/") {
				ref_name.to_owned()
			} else {
				format!("refs/heads/{ref_name}")
			};
			if self.branch_is_checked_out(&full)? {
				return Err(Error::backend(
					"git worktree add",
					format!("'{full}' is already checked out"),
				));
			}
			if repo
				.try_find_reference(&full)
				.map_err(|e| Error::backend("git worktree add", e))?
				.is_none()
			{
				update_reference(
					&repo,
					"git worktree add",
					full.as_str(),
					id,
					gix::refs::transaction::PreviousValue::MustNotExist,
					"branch: Created from worktree add",
					false,
				)?;
			}
			format!("ref: {full}")
		};

		#[cfg(test)]
		test_hooks::after_destination_checked(path);
		// Without a work tree there is no checkout to clone from. A clone
		// backend puts a directory of its own at the destination, which would
		// replace a link the caller has there: through a link the tree is
		// checked out, as git does.
		let preferred = match options.clone {
			_ if !self.has_worktree() || destination_is_link => None,
			WorktreeClone::Off => None,
			WorktreeClone::Auto => Some(None),
			WorktreeClone::Prefer(kind) => Some(Some(kind)),
		};
		let lock = options.lock.as_deref();
		let mut pending = PendingWorktree::begin(path, &self.info().common_dir, &head, lock)?;
		pending.linked = linked;
		let mut clone_error =
			(destination_is_link && matches!(options.clone, WorktreeClone::Prefer(_))).then(|| {
				format!(
					"git worktree add: '{}' is a link, which a clone would replace; the tree was \
					 checked out through it",
					path.display()
				)
			});
		if let Some(preferred) = preferred {
			for kind in omp_iso::clone_candidates(preferred) {
				match self.worktree_add_cloned(&pending, id, kind, options.keep_changes) {
					Ok(()) => {
						notes.extend(pending.unlocked_note());
						notes.extend(pending.finish(lock));
						return Ok(WorktreeAddResult { cloned_with: Some(kind), clone_error, notes });
					},
					Err(CloneAttemptError::Unavailable(reason)) => {
						if matches!(options.clone, WorktreeClone::Prefer(_)) {
							clone_error = Some(reason);
						}
						pending.reset_tree()?;
					},
					Err(CloneAttemptError::Other(err)) => {
						clone_error = Some(err.to_string());
						pending.reset_tree()?;
					},
				}
			}
		}

		pending.link()?;
		let linked = Self::require(path)?;
		let linked_repo = linked.gix()?;
		checkout_tree(&linked, &linked_repo, id, true)?;
		if options.keep_changes {
			self.seed_worktree_changes(path, &pending.admin, id)?;
		}
		notes.extend(pending.unlocked_note());
		notes.extend(pending.finish(lock));
		Ok(WorktreeAddResult { cloned_with: None, clone_error, notes })
	}

	/// Remove the registration an interrupted [`Self::worktree_add`] of `path`
	/// left, and empty the tree that add made, so `path` can be added again.
	/// Only a registration that names `path` and holds the add-in-progress
	/// marker is considered. It goes when no process holds that marker any more,
	/// its `locked` file holds exactly what the add wrote, its `HEAD` is still
	/// what the add wrote (or was never written) and has no reflog, it holds no
	/// refs of the worktree's own, and `path` is missing, or is still the
	/// directory the add made (same device and inode, and the token the add set
	/// on it) with no repository in it (no `.git` but the add's own gitfile at
	/// its root, and no bare repository the add's commit does not track, the
	/// root included) and nothing mounted in it. Symlinks in the tree are
	/// removed, never followed. A tree more than 256 directories deep, or on a
	/// system that reports no mount ids (neither `statx` nor
	/// `/proc/self/fdinfo`) or where reading them fails, is refused. Files
	/// written into that tree after the add stopped, changes staged there, and a
	/// merge or cherry-pick begun there go with it; so does a commit made there
	/// and left by a checkout back to the add's commit when
	/// `core.logAllRefUpdates` is off, which leaves no trace in `HEAD`. A live
	/// add, a lock someone changed or removed, a commit or checkout made there,
	/// a directory made again in its place, a repository or a mount point in the
	/// tree, or a platform that cannot check these is refused with a message
	/// naming the registration, and nothing is removed. Where `statx` gives no
	/// mount ids (before Linux 5.8), each entry's is read from
	/// `/proc/self/fdinfo`, a file's through an `O_PATH` descriptor. A mount
	/// made during the emptying, or an entry the system will not remove (an NFS
	/// client's `.nfs…` name for a deleted file still open, an `EBUSY` from a
	/// FUSE daemon or an SMB server), stops the emptying there: what the
	/// emptying reached before it is gone, the registration is kept, and the
	/// message names the entry and the error, and says whether the emptying had
	/// touched nothing at that entry or had emptied that directory and then
	/// could not remove it. The token stays on the emptied directory.
	/// Registrations earlier reclaims moved out of git's view and did not delete
	/// go first. Returns one note per removal, for the caller to show.
	pub fn worktree_reclaim_abandoned(&self, path: &Path) -> Result<Vec<String>> {
		let common = &self.info().common_dir;
		sweep_moved_registrations(common);
		let Ok(entries) = fs::read_dir(common.join("worktrees")) else {
			return Ok(Vec::new());
		};
		let target = resolve_leaf(path);
		let mut notes = Vec::new();
		for entry in entries {
			let admin = entry?.path();
			if registered_tree(&admin).is_some_and(|tree| resolve_leaf(&tree) == target)
				&& fs::symlink_metadata(admin.join(ADD_IN_PROGRESS)).is_ok()
			{
				notes.extend(reclaim_abandoned_add(common, &admin, path)?);
			}
		}
		Ok(notes)
	}

	/// Paths under the source root, relative to it, that a clone into `path`
	/// must leave out: `path` itself and every other worktree of the repository.
	fn clone_holes(&self, path: &Path) -> Result<Vec<PathBuf>> {
		let root = fs::canonicalize(self.root())?;
		let mut holes = Vec::new();
		let mut add = |candidate: PathBuf| {
			if let Ok(relative) = candidate.strip_prefix(&root)
				&& !relative.as_os_str().is_empty()
			{
				holes.push(relative.to_path_buf());
			}
		};
		add(canonical_target(path)?);
		for worktree in self.worktrees()? {
			if let Ok(canonical) = fs::canonicalize(&worktree.path) {
				add(canonical);
			}
		}
		Ok(holes)
	}

	/// Replicate the source checkout's uncommitted state onto a worktree at
	/// `path` freshly checked out at the source `HEAD` (`head_commit`): copy
	/// every staged, dirty tracked, and untracked file (deleting what the
	/// source deleted), then install the source index so staged hunks stay
	/// staged, with its stat cache rebased onto the files now on disk.
	fn seed_worktree_changes(
		&self,
		path: &Path,
		admin: &Path,
		head_commit: gix::hash::ObjectId,
	) -> Result<()> {
		let repo = self.gix()?;
		let (dirty_tracked, untracked) = collect_clone_reconciliation_paths(&repo)?;
		// One snapshot of the source index decides which paths to copy and is
		// what gets installed, so a concurrent `git add` in the source cannot
		// split the two.
		let source_index = if self.info().git_dir.join("index").is_file() {
			Some(load_index_or_empty(&repo, "git worktree add")?)
		} else {
			None
		};
		// The checkout wrote `HEAD` content, so paths whose index entry differs
		// from `HEAD` (staged edits, additions, and deletions) need the source
		// bytes too, even when the source worktree matches its index.
		let staged = match &source_index {
			Some(source_index) => {
				let head_index = repo
					.index_from_tree(&commit_tree(&repo, &head_commit)?)
					.map_err(|err| Error::backend("git worktree add", err))?;
				index_diff_paths(source_index, &head_index)
			},
			None => BTreeSet::new(),
		};

		for relative in dirty_tracked.iter().chain(&untracked).chain(&staged) {
			copy_worktree_path(self.root(), path, relative.as_bstr())?;
		}
		let Some(mut index) = source_index else {
			return Ok(());
		};
		// The source stat cache describes the source files. Checkout filters
		// (e.g. `core.autocrlf`) can write clean files at a different size, and
		// git reports a size mismatch as modified without hashing the content.
		refresh_clean_index_stats(&mut index, path, &dirty_tracked)?;
		index.set_path(admin.join("index"));
		index
			.write(INDEX_WRITE)
			.map_err(|err| Error::backend("git worktree add", err))
	}

	/// Fills the pending registration's tree with a `kind` clone of the source
	/// and reconciles it with the target commit.
	fn worktree_add_cloned(
		&self,
		pending: &PendingWorktree,
		id: gix::hash::ObjectId,
		kind: omp_iso::BackendKind,
		keep_changes: bool,
	) -> std::result::Result<(), CloneAttemptError> {
		let path = pending.path.as_path();
		let repo = self.gix()?;
		for key in ["core.sparseCheckout", "core.splitIndex"] {
			if repo.config_snapshot().string(key).is_some_and(|value| {
				!matches!(value.to_str_lossy().as_ref(), "false" | "no" | "off" | "0")
			}) {
				return Err(Error::backend("git worktree add", format!("{key} is enabled")).into());
			}
		}
		let source_index = self.info().git_dir.join("index");
		if !source_index.is_file() {
			return Err(Error::backend("git worktree add", "source index is missing").into());
		}

		// One status of the source decides what the clone leaves out and how
		// the copy is reconciled. A path the source neither tracks nor ignores
		// is the user's uncommitted work, which only a kept-changes add
		// carries. A directory below the root holding a `.git` entry is another
		// checkout (a submodule, a linked worktree, a cloned dependency), which
		// no add carries: its `.git` names an administrative directory of its
		// own source, or a relative one that means nothing in the new tree.
		let (dirty_tracked, untracked) = collect_clone_reconciliation_paths(&repo)?;
		let mut exclusions = omp_iso::CloneExclusions::default();
		exclusions.path(".git").marker(".git");
		for hole in self.clone_holes(path)? {
			exclusions.path(hole);
		}
		if !keep_changes {
			for relative in &untracked {
				exclusions.path(relative.to_path_lossy().into_owned());
			}
		}
		let left_out: BTreeSet<PathBuf> = omp_iso::backend(kind)
			.clone_tree(self.root(), path, &exclusions)
			.map_err(|err| {
				if err.is_unavailable() {
					CloneAttemptError::Unavailable(format!("git worktree add: {err}"))
				} else {
					CloneAttemptError::Other(Error::backend("git worktree add", err))
				}
			})?
			.into_iter()
			.collect();
		pending.link()?;
		fs::copy(&source_index, pending.admin.join("index"))?;

		let linked = Self::require(path)?;
		let linked_repo = linked.gix()?;
		let mut current = load_index_or_empty(&linked_repo, "git worktree add")?;
		// Backends may clone entire subtrees atomically. Apply the same
		// nonrelocatable-directory policy to every backend's disposable copy,
		// independently of Git's ignore rules.
		let mut excluded = prune_nonrelocatable_clone_dirs(path, &current)?;
		// What the target tracks below a checkout the clone left out (a
		// submodule's gitlink, files tracked beside a nested `.git`) is
		// restored like a nonrelocatable directory's tracked files.
		excluded.extend(left_out.iter().cloned());
		if keep_changes {
			// Environment artifacts and other checkouts are never carried,
			// but tracked edits beneath an excluded directory still belong to
			// the user. A gitlink is left an empty directory, as git's own
			// checkout leaves a submodule.
			if !excluded.is_empty() {
				for entry in current.entries() {
					let relative = entry.path(&current);
					if !relative
						.to_path_lossy()
						.ancestors()
						.any(|parent| excluded.contains(parent))
					{
						continue;
					}
					if entry.mode != gix::index::entry::Mode::COMMIT {
						copy_worktree_path(self.root(), path, relative)?;
					} else if !behind_link(path, &relative.to_path_lossy())? {
						fs::create_dir_all(path.join(relative.to_path_lossy()))?;
					}
				}
				// git treats a directory holding a `.git` it cannot open (an
				// empty one, or one naming an administrative directory that is
				// gone), and one the outer index tracks, as ordinary content,
				// and its status names the untracked files inside it: those
				// are the user's work too. A checkout git can open is reported
				// as itself (`?? dir/`), never by the files below it, so it
				// stays out. Nothing below a nonrelocatable directory (a
				// virtual environment, a CMake build directory) is carried,
				// as the clone prunes those wherever it copies them.
				for relative in &untracked {
					let relative_path = relative.to_path_lossy();
					if relative_path
						.ancestors()
						.skip(1)
						.any(|parent| left_out.contains(parent))
						&& !relative_path.file_name().is_some_and(is_dotenv)
						&& !relative_path
							.ancestors()
							.skip(1)
							.any(|parent| is_nonrelocatable_dir(&self.root().join(parent)))
					{
						copy_worktree_path(self.root(), path, relative.as_bstr())?;
					}
				}
			}
			// The clone already mirrors the source's live tree and the copied
			// index carries its staged state. Only the stat cache is stale
			// (new inodes); refresh it for entries the source reports clean so
			// dirty files still hash on the next status.
			refresh_clean_index_stats(&mut current, path, &dirty_tracked)?;
			return current
				.write(INDEX_WRITE)
				.map_err(|err| Error::backend("git worktree add", err).into());
		}
		let tree = commit_tree(&linked_repo, &id)?;
		let mut target = linked_repo
			.index_from_tree(&tree)
			.map_err(|err| Error::backend("git worktree add", err))?;

		let differing = index_diff_paths(&current, &target);
		let (write_paths, removed): (BTreeSet<BString>, BTreeSet<BString>) = differing
			.into_iter()
			.partition(|entry_path| target.entry_by_path(entry_path.as_bstr()).is_some());
		let mut delete = removed;
		delete.extend(
			dirty_tracked
				.iter()
				.filter(|entry_path| target.entry_by_path(entry_path.as_bstr()).is_none())
				.cloned(),
		);

		let mut write = write_paths;
		if !excluded.is_empty() {
			write.extend(target.entries().iter().filter_map(|entry| {
				let relative = entry.path(&target);
				relative
					.to_path_lossy()
					.ancestors()
					.any(|parent| excluded.contains(parent))
					.then(|| relative.to_owned())
			}));
		}
		write.extend(
			dirty_tracked
				.iter()
				.filter(|entry_path| target.entry_by_path(entry_path.as_bstr()).is_some())
				.cloned(),
		);

		// The clone carries the source's permission bits, so open each real
		// directory leading to an entry about to be removed or written. Behind
		// a symlinked ancestor the entry may lie outside the clone: leave it,
		// and gix replaces that ancestor with a directory on write.
		let mut open = HashSet::new();
		for relative in &delete {
			let full = path.join(relative.to_path_lossy());
			if !unlock_parents(path, &full, &mut open)? {
				continue;
			}
			match fs::remove_file(&full) {
				Ok(()) => prune_empty_parents(path, full.parent(), &BTreeSet::new())?,
				Err(err) if err.kind() == std::io::ErrorKind::NotFound => {},
				Err(err) => return Err(err.into()),
			}
		}
		// gix overwrites an existing file in place, which a read-only copy
		// refuses, and clears a colliding directory with a plain
		// `remove_dir_all`, which a read-only subtree refuses. Clear each target
		// first so gix creates it fresh, as git's checkout does; submodule
		// checkouts stay.
		for relative in &write {
			let gitlink = target
				.entry_by_path(relative.as_bstr())
				.is_some_and(|entry| entry.mode == gix::index::entry::Mode::COMMIT);
			let full = path.join(relative.to_path_lossy());
			if !gitlink && unlock_parents(path, &full, &mut open)? {
				force_remove(path, &full)?;
			}
		}

		// `remove_entries` keeps the path backing even when it drops every
		// entry, and gix's checkout asserts the two are empty together; a
		// clone that already matches the target tree must not enter it.
		let changed = if write.is_empty() {
			None
		} else {
			let mut changed = target.clone();
			changed.remove_entries(|_, entry_path, _| !write.contains(entry_path));
			let mut checkout_options = linked_repo
				.checkout_options(gix::worktree::stack::state::attributes::Source::IdMapping)
				.map_err(|err| Error::backend("git worktree add", err))?;
			checkout_options.overwrite_existing = true;
			let progress = gix::progress::Discard;
			let interrupt = std::sync::atomic::AtomicBool::new(false);
			let outcome = gix::worktree::state::checkout(
				&mut changed,
				path,
				linked_repo
					.objects
					.into_arc()
					.map_err(|err| Error::backend("git worktree add", err))?,
				&progress,
				&progress,
				&interrupt,
				checkout_options,
			)
			.map_err(|err| Error::backend("git worktree add", with_causes(&err)))?;
			if !outcome.collisions.is_empty() || !outcome.errors.is_empty() {
				return Err(
					Error::backend(
						"git worktree add",
						format!(
							"checkout reported {} collisions and {} errors",
							outcome.collisions.len(),
							outcome.errors.len()
						),
					)
					.into(),
				);
			}
			Some(changed)
		};

		for (entry, entry_path) in target.entries_mut_with_paths() {
			if let Some(written) = changed
				.as_ref()
				.and_then(|changed| changed.entry_by_path(entry_path))
			{
				entry.stat = written.stat;
			} else {
				let metadata = gix::index::fs::Metadata::from_path_no_follow(
					&path.join(entry_path.to_path_lossy()),
				)?;
				entry.stat = gix::index::entry::Stat::from_fs(&metadata)
					.map_err(|err| Error::backend("git worktree add", err))?;
			}
		}
		target
			.write(INDEX_WRITE)
			.map_err(|err| Error::backend("git worktree add", err))?;
		// The clone carried only what the source tracks or ignores, and the
		// target can leave unignored a path the source ignores. Only now are
		// the target's ignore files and index in place. Clean this fresh clone
		// through the existing repository-safe walk; keep target-ignored
		// caches, including those with read-only entries.
		linked
			.clean_with(&CleanOptions::default(), |full| force_remove(path, full))
			.map_err(Into::into)
	}

	/// Resolve the executable hook `name` as git's `find_hook` does: under
	/// `core.hooksPath`, read as a git pathname (`~/`, `~user/` and
	/// `%(prefix)/` expand; a relative value resolves against the checkout
	/// root), or else the shared `hooks` directory, which linked worktrees read
	/// from the common dir. `None` when the hook is missing or not executable.
	///
	/// # Errors
	/// [`Error::Backend`] when `core.hooksPath` cannot be interpolated (e.g.
	/// `~/` without a home directory, unknown `~user`), where git also fails.
	pub fn hook_path(&self, name: &str) -> Result<Option<PathBuf>> {
		self.hook_path_in(&self.gix()?, name)
	}

	/// [`Self::hook_path`] read through `repo`'s config; the commit path passes
	/// its handle so a `core.hooksPath` from `GIT_CONFIG_GLOBAL` applies.
	fn hook_path_in(&self, repo: &gix::Repository, name: &str) -> Result<Option<PathBuf>> {
		let config = repo.config_snapshot();
		// Git looks up `/<name>` for an empty value, so no hooks-directory
		// hook runs; gix refuses to interpolate an empty path.
		if config
			.string("core.hooksPath")
			.is_some_and(|value| value.is_empty())
		{
			return Ok(None);
		}
		let configured = config
			.trusted_path("core.hooksPath")
			.map_err(|err| Error::backend("git core.hooksPath", err))?;
		let dir = configured
			.map_or_else(|| self.info().common_dir.join("hooks"), |path| self.root().join(path));
		let hook = dir.join(name);
		Ok(hook_is_executable(&hook).then_some(hook))
	}

	/// Remove a linked worktree of this repository, returning false when
	/// dirty and not forced.
	///
	/// `path` names the checkout's root, spelled any way that leads there.
	/// Anything else (a checkout another repository registered, this
	/// repository's own checkout, a directory inside a linked worktree, a
	/// directory whose `.git` is a link to or a copy of a linked worktree's)
	/// is refused, and nothing is deleted.
	///
	/// The check runs first, as `git worktree remove` checks, so a path that
	/// is no worktree of this repository is refused without a wait for the
	/// registration lock. Then, under the lock, the check runs again, and the
	/// clean check: one from before the wait would miss an edit made while
	/// the removal waited. The clean check runs the repository's clean
	/// filters with [`HOLDER_ENV`](omp_iso::worktree_registration::HOLDER_ENV)
	/// naming the lock (see [`gix_with_filters_under`]): an omp step of this
	/// repository that a filter runs runs under the lock, rather than wait
	/// for it for ever. Then the registration is moved out of `worktrees/`
	/// while the checkout's `.git` still names it, and the checkout and the
	/// moved registration are deleted. Stock git takes no lock: once the
	/// checkout is gone, a `git worktree prune` takes a registration still in
	/// `worktrees/` for dead, and a `git worktree add` may make one of the
	/// same name for another tree, which a deletion by that name would take.
	/// As with `git worktree remove`, the registration goes even when the
	/// checkout cannot be deleted whole.
	///
	/// # Errors
	/// Also when the registration lock cannot be taken; nothing is deleted
	/// then.
	pub fn worktree_remove(&self, path: &Path, force: bool) -> Result<bool> {
		let Some(linked) = Self::discover(path)? else {
			return Ok(false);
		};
		// A symlink passed as the target leads to the checkout to delete:
		// deleting the link would leave the checkout behind, its `.git` file
		// naming a registration that is gone. As with `git worktree remove`,
		// the link itself stays. Some Windows file systems (RAM disks among
		// them) name no final path; there a path that is no link is the
		// checkout as given.
		let checkout = match fs::canonicalize(path) {
			Ok(real) => real,
			Err(_) if !fs::symlink_metadata(path)?.file_type().is_symlink() => path.to_path_buf(),
			Err(err) => return Err(err.into()),
		};
		let admin = linked.info().git_dir.clone();
		self.check_worktree_registration(path, &checkout, &admin)?;
		let common = &self.info().common_dir;
		let registration = omp_iso::worktree_registration::lock_worktree_registrations(common)?;
		self.check_worktree_registration(path, &checkout, &admin)?;
		if !force && tracked_worktree_dirty(&linked, &registration)? {
			return Ok(false);
		}
		let Some((taken, _)) = take_registration(&admin, &checkout, common, "git worktree remove")?
		else {
			return Err(Error::backend(
				"git worktree remove",
				format!("the registration {} of {} changed meanwhile", admin.display(), path.display()),
			));
		};
		let removed = fs::remove_dir_all(&checkout);
		#[cfg(test)]
		tests::deletion_gap();
		let dropped = fs::remove_dir_all(&taken);
		// Gone once no other step holds a registration there.
		let _ = taken.parent().map(fs::remove_dir);
		removed?;
		dropped?;
		Ok(true)
	}

	/// Refuses the removal of `path` (resolved, `checkout`) unless `admin`,
	/// the registration its `.git` file names, is one of this repository's,
	/// names `checkout` back, and is the registration `checkout`'s own `.git`
	/// names, all read as git reads them.
	///
	/// The registration must name the checkout directory itself: a `.git`
	/// that is a link to (or a hard link of) a linked worktree's makes
	/// another directory look like that worktree, as no file comparison of
	/// the two `.git` files can tell. Paths are compared by file identity.
	/// Git writes them resolved, while this repository and the target may
	/// each be spelled through a symlink, a short (8.3) name, another case, a
	/// `\\?\` prefix or a share of the local drive, and no comparison of
	/// spellings matches a share with its drive.
	fn check_worktree_registration(&self, path: &Path, checkout: &Path, admin: &Path) -> Result<()> {
		use omp_iso::{identity::same_file, worktree_registration as registration};
		let refuse = |why: String| {
			Err(Error::backend(
				"git worktree remove",
				format!(
					"{} is not the root of a linked worktree of this repository: {why}",
					path.display()
				),
			))
		};
		let registrations = self.info().common_dir.join("worktrees");
		let ours = admin
			.parent()
			.is_some_and(|parent| same_file(parent, &registrations).unwrap_or(false));
		if !ours {
			return refuse(format!(
				"its registration {} is not in {}",
				admin.display(),
				registrations.display()
			));
		}
		match registration::registered_checkout(admin) {
			Ok(named) if same_file(&named, checkout).unwrap_or(false) => {},
			Ok(named) => {
				return refuse(format!(
					"its registration {} names {}",
					admin.display(),
					named.display()
				));
			},
			Err(err) => {
				return refuse(format!(
					"its registration {} names no checkout ({err})",
					admin.display()
				));
			},
		}
		match registration::read_gitfile(&checkout.join(".git")) {
			Ok(named) if same_file(&named, admin).unwrap_or(false) => Ok(()),
			Ok(named) => {
				refuse(format!("its .git names {}, not {}", named.display(), admin.display()))
			},
			Err(err) => refuse(format!("its .git names no registration ({err})")),
		}
	}

	/// Prune linked-worktree administration entries whose back-reference
	/// vanished. As `git worktree prune`, a locked entry is kept. Stricter
	/// than git, an entry is pruned only when its back-reference is known to
	/// be gone: a relative `gitdir`, an unreadable one, a target whose lookup
	/// fails other than with "not found", and a file in place of an entry's
	/// directory keep it, and a final symlink is never followed.
	pub fn worktree_prune(&self) -> Result<()> {
		let root = self.info().common_dir.join("worktrees");
		if !root.is_dir() {
			return Ok(());
		}
		// Under the registration lock, no `git worktree add` of omp's rcopy
		// backend, in this process or another, is still writing an entry that
		// looks dead here or meets an entry half deleted.
		// A lock that cannot be taken fails the prune, which deletes nothing.
		let _registration =
			omp_iso::worktree_registration::lock_worktree_registrations(&self.info().common_dir)?;
		let Ok(entries) = fs::read_dir(&root) else {
			return Ok(());
		};
		for entry in entries {
			let entry = entry?;
			if worktree_entry_is_dead(&entry.path()) {
				fs::remove_dir_all(entry.path())?;
			}
		}
		Ok(())
	}
}

/// Whether a `worktrees/<id>` administration entry may be pruned.
///
/// `locked` and an absolute `gitdir` target are tested without following a
/// final symlink, as git tests them: a dangling link is something there, not
/// something gone. A relative `gitdir` (git writes one with
/// `worktree.useRelativePaths`) keeps the entry: git resolves it through its
/// last symlink, which this check never follows, so the check cannot tell
/// that its checkout is gone. Anything under `worktrees/` that is not a
/// directory is kept.
fn worktree_entry_is_dead(entry: &Path) -> bool {
	if !entry.is_dir() || !is_not_found(fs::symlink_metadata(entry.join("locked"))) {
		return false;
	}
	let back = match fs::read_to_string(entry.join("gitdir")) {
		Ok(back) => back,
		Err(err) => return err.kind() == io::ErrorKind::NotFound,
	};
	let back = Path::new(back.trim());
	if back.as_os_str().is_empty() {
		return true;
	}
	back.is_absolute() && is_not_found(fs::symlink_metadata(back))
}

/// Whether a metadata lookup found nothing at its path (any other error means
/// it cannot tell).
fn is_not_found(metadata: io::Result<fs::Metadata>) -> bool {
	matches!(metadata, Err(err) if err.kind() == io::ErrorKind::NotFound)
}

/// One call's commit message. Dropped on every exit, including hook, signer,
/// and ref-update failures.
///
/// The message hooks edit the path they are given. Sharing
/// `.git/COMMIT_EDITMSG` lets an overlapping `commit_create` replace that file
/// between the write and the reread, so both commits record the other call's
/// subject and body.
#[must_use = "dropping the guard deletes the commit message file"]
struct CommitMessageFile {
	path: PathBuf,
}

impl CommitMessageFile {
	fn create(git_dir: &Path, message: &str) -> Result<Self> {
		use std::sync::atomic::{AtomicU64, Ordering};
		static NEXT: AtomicU64 = AtomicU64::new(0);
		let n = NEXT.fetch_add(1, Ordering::Relaxed);
		let tick = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map_or(0, |elapsed| elapsed.as_nanos());
		let path = git_dir.join(format!(".omp-commit-msg-{}-{tick}-{n}", std::process::id()));
		// Close before the guard exists so a failed write can unlink the
		// partial file on Windows, where an open handle blocks removal.
		let mut file = fs::OpenOptions::new()
			.write(true)
			.create_new(true)
			.open(&path)?;
		let written = file.write_all(message.as_bytes());
		drop(file);
		let message_file = Self { path };
		written?;
		Ok(message_file)
	}
}

impl Drop for CommitMessageFile {
	fn drop(&mut self) {
		let _ = fs::remove_file(&self.path);
	}
}

/// Environment every hook gets when the commit has a hook session: what
/// `git commit -m` exports (`GIT_EDITOR=:`, since no editor runs; hooks such as
/// trailer stampers test it) plus the `OMPCODE`/`CLAUDECODE` markers the shell
/// tool sets in `buildSpawnEnv` (`packages/utils/src/procmgr.ts`). Those two
/// keys must stay in sync with it; its other keys are not mirrored.
const SESSION_HOOK_ENV: [(&str, &str); 3] =
	[("GIT_EDITOR", ":"), ("OMPCODE", "1"), ("CLAUDECODE", "1")];

/// Run a commit hook; `index_path` is exported as `GIT_INDEX_FILE` when the
/// commit is built from an alternate index, as `git commit --only` does.
/// `exec_path_failed` is the commit's record of a failed `git --exec-path`
/// probe (see [`git_exec_path`]).
///
/// Like `git commit`, the hook's stdout goes to its stderr: a rejection
/// carries both streams, interleaved, in the `stderr` of [`Error::Cli`], so
/// hooks that report on stdout (the `pre-commit` framework) still explain the
/// failure.
fn run_commit_hook(
	repository: &GitRepo,
	repo: &gix::Repository,
	name: &str,
	args: &[&OsStr],
	options: &CommitOptions,
	exec_path_failed: &Cell<bool>,
) -> Result<()> {
	let configured = hook_configured(repo, name);
	let mut command = match repository.hook_path_in(repo, name)? {
		// Windows CreateProcess cannot execute a shebang script directly.
		Some(hook) if !configured && !cfg!(windows) => {
			let mut command = Command::new(hook);
			export_git_exec_path(&mut command, repository.root(), exec_path_failed);
			command
		},
		None if !configured => return Ok(()),
		// Only git runs config-defined hooks, together with the hooks-directory
		// file in its own order, and through its own shell on Windows, exactly
		// as `git commit` does.
		_ => {
			let mut command = Command::new("git");
			command.args(["hook", "run", "--ignore-missing", name, "--"]);
			command
		},
	};
	let command_name = || format!("git commit ({name} hook)");
	let io_failed = |err: io::Error| Error::Cli {
		command:   command_name(),
		exit_code: 1,
		stdout:    String::new(),
		stderr:    err.to_string(),
	};
	super::cli::detach_from_terminal(&mut command);
	if let Some(index_path) = &options.index_path {
		command.env("GIT_INDEX_FILE", index_path);
	}
	if let Some(session) = &options.hook_session {
		command
			.env("PI_SESSION_ID", &session.session_id)
			.env("PI_SESSION_FILE", &session.session_file)
			.env("PI_TOOL_CALL_ID", &session.tool_call_id)
			.envs(SESSION_HOOK_ENV);
	}
	let (mut reader, writer) = io::pipe().map_err(io_failed)?;
	let stderr = writer.try_clone().map_err(io_failed)?;
	let mut child = command
		.args(args)
		.current_dir(repository.root())
		.env("GIT_DIR", &repository.info().git_dir)
		.env("GIT_WORK_TREE", repository.root())
		.env("GIT_TERMINAL_PROMPT", "0")
		.stdin(Stdio::null())
		.stdout(writer)
		.stderr(stderr)
		.spawn()
		.map_err(io_failed)?;
	// `command` holds the parent's write ends; the read below sees EOF only
	// once they are closed.
	drop(command);
	let mut output = Vec::new();
	let read = reader.read_to_end(&mut output);
	let status = child.wait().map_err(io_failed)?;
	read.map_err(io_failed)?;
	if status.success() {
		return Ok(());
	}
	Err(Error::Cli {
		command:   command_name(),
		exit_code: status.code().unwrap_or(1),
		stdout:    String::new(),
		stderr:    String::from_utf8_lossy_owned(output),
	})
}

/// Give a hook the helper executes itself what git's `setup_path()` exports to
/// every hook `git commit` runs: `GIT_EXEC_PATH`, and that directory first on
/// `PATH`. Formatters test the variable to detect hook mode and otherwise stage
/// the whole worktree diff. Both stay inherited when [`git_exec_path`] has no
/// answer.
fn export_git_exec_path(command: &mut Command, cwd: &Path, failed: &Cell<bool>) {
	let Some(exec_path) = git_exec_path(cwd, failed) else {
		return;
	};
	// Git keeps the exported value verbatim, but anchors the PATH entry
	// before starting the hook so it survives a change of directory.
	let mut path = cwd.join(&exec_path).into_os_string();
	if let Some(inherited) = std::env::var_os("PATH") {
		path.push(if cfg!(windows) { ";" } else { ":" });
		path.push(inherited);
	}
	command.env("GIT_EXEC_PATH", exec_path).env("PATH", path);
}

/// Git's exec directory as `git --exec-path` resolves it: a non-empty
/// `GIT_EXEC_PATH` verbatim, bytes intact, else the installation's built-in
/// directory. `None` when git cannot report the built-in directory or reports
/// one that is not UTF-8, which the captured output can only hold lossily.
///
/// Only a directory that git reported is kept, for the process. One probe
/// runs at a time, and a hook that needs the answer while a probe runs waits
/// for that probe and takes its answer, also when it gave none, even if a
/// later probe starts before it wakes. A probe that gives no answer (git could
/// not start, ran out of time or was killed) is not kept, as one slow start
/// under load must not take the variable from every later hook: a commit that
/// asks after it ended starts another. It sets `failed`, the record of one
/// commit, in each commit that took it, so that the later hooks of that
/// commit do not wait for git again.
fn git_exec_path(cwd: &Path, failed: &Cell<bool>) -> Option<OsString> {
	if let Some(path) = std::env::var_os("GIT_EXEC_PATH").filter(|path| !path.is_empty()) {
		return Some(path);
	}
	static STATE: Mutex<ExecPath> = Mutex::new(ExecPath { built_in: None, running: None });
	let mut state = STATE.lock().unwrap_or_else(PoisonError::into_inner);
	if state.built_in.is_some() || failed.get() {
		return state.built_in.as_ref().map(OsString::from);
	}
	let answer = if let Some(probe) = state.running.clone() {
		drop(state);
		#[cfg(test)]
		tests::after_probe_joined();
		probe.answer()
	} else {
		let probe = Arc::new(ExecPathProbe::default());
		state.running = Some(Arc::clone(&probe));
		drop(state);
		// Git runs without the lock, so a caller can join the probe meanwhile.
		let mut end = EndProbe { state: &STATE, probe, answer: None };
		// Hooks run on the commit path, which has no render deadline.
		let args = ["--exec-path".to_owned()];
		end.answer = super::cli::run_sync(cwd, &args, super::cli::COMMAND_TIMEOUT)
			.ok()
			.filter(|out| out.exit_code == 0)
			.map(|out| out.stdout.trim_end_matches(['\r', '\n']).to_owned())
			.filter(|path| !path.is_empty() && !path.contains(char::REPLACEMENT_CHARACTER));
		end.answer.clone()
	};
	failed.set(answer.is_none());
	answer.map(OsString::from)
}

/// What the commit hooks of this process know of git's exec directory.
struct ExecPath {
	/// The directory that a probe reported, kept for the process.
	built_in: Option<String>,
	/// The probe that runs. A caller that asks meanwhile holds this probe and
	/// waits for its answer alone.
	running:  Option<Arc<ExecPathProbe>>,
}

/// One `git --exec-path` probe: its answer once it ended.
#[derive(Default)]
struct ExecPathProbe {
	answer: Mutex<ProbeAnswer>,
	ended:  Condvar,
}

/// Where one probe is.
#[derive(Default)]
enum ProbeAnswer {
	/// Git runs.
	#[default]
	Running,
	/// The probe ended, with the directory that git reported or without one.
	Ended(Option<String>),
}

impl ExecPathProbe {
	/// The answer of this probe, once it ended.
	fn answer(&self) -> Option<String> {
		let mut answer = self.answer.lock().unwrap_or_else(PoisonError::into_inner);
		loop {
			if let ProbeAnswer::Ended(path) = &*answer {
				return path.clone();
			}
			answer = self
				.ended
				.wait(answer)
				.unwrap_or_else(PoisonError::into_inner);
		}
	}
}

/// Ends the running probe when its caller is done with git, also by a panic,
/// so that its waiters wake. Under the state lock it keeps a directory that
/// git reported, takes the probe out of the state and gives its answer to its
/// waiters, so a later caller starts another probe only after that.
struct EndProbe<'a> {
	state:  &'a Mutex<ExecPath>,
	probe:  Arc<ExecPathProbe>,
	answer: Option<String>,
}

impl Drop for EndProbe<'_> {
	fn drop(&mut self) {
		let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
		state.running = None;
		state.built_in.clone_from(&self.answer);
		*self
			.probe
			.answer
			.lock()
			.unwrap_or_else(PoisonError::into_inner) = ProbeAnswer::Ended(self.answer.clone());
		self.probe.ended.notify_all();
	}
}

/// Whether any `hook.<id>.event` names the hook `name`. Git (2.54+) runs such
/// config-defined hooks in addition to the hooks-directory file; whether one is
/// disabled or lacks a command is left to `git hook run`.
fn hook_configured(repo: &gix::Repository, name: &str) -> bool {
	repo
		.config_snapshot()
		.sections_by_name("hook")
		.into_iter()
		.flatten()
		.any(|section| section.values("event").iter().any(|event| event == name))
}

/// Write a signed commit object through `git commit-tree -S`, which runs the
/// signer configured by `gpg.format`/`gpg.program`/`user.signingKey`.
/// gitoxide cannot sign, so this is the one commit path that leaves the
/// process; HEAD is still updated in-process by the caller.
fn sign_commit(
	repository: &GitRepo,
	message: &str,
	tree: gix::hash::ObjectId,
	parents: &[gix::hash::ObjectId],
	author: gix::actor::SignatureRef<'_>,
	committer: gix::actor::SignatureRef<'_>,
) -> Result<gix::hash::ObjectId> {
	let mut args = vec![
		// The repository was opened with `Trust::Full`; without this override
		// git's ownership check rejects checkouts owned by another user
		// (host-mounted repositories in containers) that commit fine unsigned.
		"-c".to_owned(),
		"safe.directory=*".to_owned(),
		"commit-tree".to_owned(),
		"-S".to_owned(),
		tree.to_hex().to_string(),
	];
	for parent in parents {
		args.push("-p".to_owned());
		args.push(parent.to_hex().to_string());
	}
	// Raw `<seconds> <offset>` dates need the `@` marker: without it git falls
	// back to its approximate-date parser, which rejects timestamps under
	// nine digits.
	let author_date = format!("@{}", author.time);
	let committer_date = format!("@{}", committer.time);
	let env: [(&str, &OsStr); 6] = [
		("GIT_AUTHOR_NAME", &author.name.to_os_str_lossy()),
		("GIT_AUTHOR_EMAIL", &author.email.to_os_str_lossy()),
		("GIT_AUTHOR_DATE", author_date.as_ref()),
		("GIT_COMMITTER_NAME", &committer.name.to_os_str_lossy()),
		("GIT_COMMITTER_EMAIL", &committer.email.to_os_str_lossy()),
		("GIT_COMMITTER_DATE", committer_date.as_ref()),
	];
	// The message travels over stdin so it reaches git byte-for-byte, with no
	// file path to re-encode.
	let output = super::cli::run_sync_write(
		repository.root(),
		&args,
		super::cli::COMMAND_TIMEOUT,
		&super::cli::SyncWrite { stdin: message.as_bytes(), env: &env },
	)?
	.into_checked(&args)?;
	gix::hash::ObjectId::from_hex(output.stdout.trim().as_bytes())
		.map_err(|err| Error::backend("git commit-tree", err))
}

/// Mirrors git's `find_hook`: any failure to stat the hook (missing, or
/// `core.hooksPath` pointing at a non-directory such as `/dev/null`) means
/// "no hook", never a commit failure.
fn hook_is_executable(path: &Path) -> bool {
	let Ok(metadata) = fs::metadata(path) else {
		return false;
	};
	#[cfg(unix)]
	{
		use std::os::unix::fs::PermissionsExt;
		metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
	}
	#[cfg(not(unix))]
	{
		metadata.is_file()
	}
}

fn read_optional_file(path: &Path) -> Result<Option<Vec<u8>>> {
	match fs::read(path) {
		Ok(bytes) => Ok(Some(bytes)),
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
		Err(err) => Err(err.into()),
	}
}

/// Sever a copied linked worktree from its source metadata without copying
/// objects.
pub fn detach_git_dir(
	worktree_root: &Path,
	source_common_dir: &Path,
) -> Result<DetachGitDirResult> {
	let git_entry = worktree_root.join(".git");
	let meta = match fs::symlink_metadata(&git_entry) {
		Ok(meta) => meta,
		Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(DetachGitDirResult::NoGit),
		Err(e) => return Err(e.into()),
	};
	let source_common =
		fs::canonicalize(source_common_dir).unwrap_or_else(|_| normalize_path(source_common_dir));
	let original = GitRepo::require(worktree_root)?;
	// By file identity: the copy's `.git` names the source as git wrote it,
	// resolved and with the drive letter it was given, while the caller may
	// spell the source through a symlink or a share of that drive, which no
	// resolved spelling matches.
	if !omp_iso::identity::same_file(&original.info().common_dir, source_common_dir).unwrap_or(false)
	{
		return Ok(DetachGitDirResult::Independent);
	}
	let repo = original.gix()?;
	let head = read_optional_file(&original.info().head_path)?;
	let index = read_optional_file(&original.info().git_dir.join("index"))?;
	let refs = snapshot_refs(&repo)?;
	let config_values = [
		"user.name",
		"user.email",
		"core.fileMode",
		"core.splitIndex",
		"core.sparseCheckout",
		"core.sparseCheckoutCone",
	]
	.into_iter()
	.filter_map(|key| {
		repo
			.config_snapshot()
			.string(key)
			.map(|v| (key, v.to_str_lossy().into_owned()))
	})
	.collect::<Vec<_>>();
	let shared = copy_named_files(&original.info().git_dir, "sharedindex.")?;
	let sparse = read_optional_file(&original.info().git_dir.join("info/sparse-checkout"))?;
	let shallow = read_optional_file(&source_common.join("shallow"))?;
	// Under the source repository's registration lock, the tree's own
	// registration is found and moved out of `worktrees/` while the tree's
	// `.git` still names it; then `.git` is unlinked and the moved
	// registration deleted. A `git worktree add` of the source reads every
	// registration and dies on one half deleted. And stock git takes no lock:
	// once `.git` is gone, a `git worktree prune` takes the registration for
	// dead and may delete it, and a `git worktree add` may make one of the
	// same name for another tree, which a deletion by that name would take.
	let registration = if meta.is_file() {
		Some(omp_iso::worktree_registration::lock_worktree_registrations(&source_common)?)
	} else {
		None
	};
	let own_admin = if meta.is_file() {
		registered_admin(&git_entry)?
	} else {
		None
	};
	let taken = match own_admin {
		Some(admin) => take_registration(&admin, worktree_root, &source_common, "detach_git_dir")?,
		None => None,
	};
	let unlinked = if meta.is_dir() {
		fs::remove_dir_all(&git_entry)
	} else {
		fs::remove_file(&git_entry)
	};
	if let Err(err) = unlinked {
		// The registration goes back, replacing nothing; one that cannot go
		// back stays where it was moved, which the error names.
		if let Some((taken, admin)) = &taken
			&& let Err(back) = omp_iso::worktree_registration::return_registration(taken, admin)
		{
			return Err(io::Error::new(err.kind(), format!("{err}; {back}")).into());
		}
		return Err(err.into());
	}
	#[cfg(test)]
	tests::deletion_gap();
	if let Some((taken, _)) = taken {
		fs::remove_dir_all(&taken)?;
		// Gone once no other detach holds a registration there.
		let _ = taken.parent().map(fs::remove_dir);
	}
	drop(registration);
	gix::init(worktree_root).map_err(|e| Error::backend("git init", e))?;
	let objects_info = git_entry.join("objects/info");
	fs::create_dir_all(&objects_info)?;
	let mut alternates = vec![source_common.join("objects")];
	if let Ok(chained) = fs::read_to_string(source_common.join("objects/info/alternates")) {
		for line in chained
			.lines()
			.map(str::trim)
			.filter(|line| !line.is_empty())
		{
			let path = Path::new(line);
			alternates.push(if path.is_absolute() {
				path.to_owned()
			} else {
				source_common.join("objects").join(path)
			});
		}
	}
	let alternate_text = alternates
		.iter()
		.map(|p| p.to_string_lossy())
		.collect::<Vec<_>>()
		.join("\n")
		+ "\n";
	fs::write(objects_info.join("alternates"), alternate_text)?;
	for (name, id) in refs {
		write_loose_ref(&git_entry, &name, id)?;
	}
	if let Some(head) = head {
		fs::write(git_entry.join("HEAD"), head)?;
	}
	for (key, value) in config_values {
		set_config_file(&git_entry.join("config"), key, &value)?;
	}
	if let Some(bytes) = shallow {
		fs::write(git_entry.join("shallow"), bytes)?;
	}
	if let Some(bytes) = sparse {
		fs::create_dir_all(git_entry.join("info"))?;
		fs::write(git_entry.join("info/sparse-checkout"), bytes)?;
	}
	for (name, bytes) in shared {
		fs::write(git_entry.join(name), bytes)?;
	}
	if let Some(bytes) = index {
		fs::write(git_entry.join("index"), bytes)?;
	} else if let Ok(detached) = GitRepo::require(worktree_root)
		&& resolve_commit(&detached.gix()?, "HEAD").is_ok()
	{
		detached.read_tree("HEAD", None)?;
	}
	Ok(DetachGitDirResult::Detached)
}

/// Author signature for an explicit [`CommitAuthor`]; a missing date means now.
fn signature_for(author: &CommitAuthor) -> Result<gix::actor::Signature> {
	let time = match &author.date {
		Some(date) => {
			gix::date::parse(date, None).map_err(|err| Error::backend("git commit", err))?
		},
		None => gix::date::Time::now_local_or_utc(),
	};
	Ok(gix::actor::Signature {
		name: author.name.clone().into(),
		email: author.email.clone().into(),
		time,
	})
}

fn resolve_commit(repo: &gix::Repository, spec: &str) -> Result<gix::hash::ObjectId> {
	let id = repo
		.rev_parse_single(spec)
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
	let object = id
		.object()
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
	object
		.peel_to_commit()
		.map(|commit| commit.id)
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })
}

/// An object id the git CLI printed.
fn parse_object_id(hex: &str, op: &'static str) -> Result<gix::hash::ObjectId> {
	gix::hash::ObjectId::from_hex(hex.trim().as_bytes()).map_err(|err| Error::backend(op, err))
}

fn resolve_tree(repo: &gix::Repository, spec: &str) -> Result<gix::hash::ObjectId> {
	let id = repo
		.rev_parse_single(spec)
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
	let object = id
		.object()
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })?;
	object
		.peel_to_tree()
		.map(|tree| tree.id)
		.map_err(|_| Error::ObjectNotFound { spec: spec.to_owned() })
}

/// Match skipped files and sparse-directory prefixes from the shared index
/// against the tree index.
fn mark_skipped_like(index: &mut gix::index::State, shared: &gix::index::State) {
	use gix::index::entry::{Flags, Mode};

	let mut files = HashSet::new();
	let mut dirs = Vec::new();
	for entry in shared
		.entries()
		.iter()
		.filter(|entry| entry.flags.contains(Flags::SKIP_WORKTREE))
	{
		let path = entry.path(shared);
		if entry.mode == Mode::DIR {
			// Sparse-directory paths end in `/`, keeping prefix matching on
			// component boundaries.
			debug_assert!(path.ends_with(b"/"));
			dirs.push(path);
		} else {
			files.insert(path);
		}
	}
	if files.is_empty() && dirs.is_empty() {
		return;
	}
	// Sparse directories are maximal excluded subtrees, so they are sorted and
	// never nested: only the last dir <= path can contain `path`.
	for (entry, path) in index.entries_mut_with_paths() {
		let enclosing = dirs
			.partition_point(|dir| *dir <= path)
			.checked_sub(1)
			.map(|i| dirs[i]);
		if files.contains(path) || enclosing.is_some_and(|dir| path.starts_with(dir)) {
			entry.flags.insert(Flags::EXTENDED | Flags::SKIP_WORKTREE);
		}
	}
}

pub(super) fn commit_tree(
	repo: &gix::Repository,
	id: &gix::hash::ObjectId,
) -> Result<gix::hash::ObjectId> {
	let commit = repo
		.find_commit(*id)
		.map_err(|e| Error::backend("git commit", e))?;
	commit
		.tree_id()
		.map(|id| id.detach())
		.map_err(|e| Error::backend("git commit", e))
}

fn head_tree(repo: &gix::Repository) -> Result<Option<gix::hash::ObjectId>> {
	match repo
		.head()
		.map_err(|e| Error::backend("git reset", e))?
		.try_peel_to_id()
		.map_err(|e| Error::backend("git reset", e))?
	{
		Some(id) => Ok(Some(
			id.object()
				.map_err(|e| Error::backend("git reset", e))?
				.peel_to_commit()
				.map_err(|e| Error::backend("git reset", e))?
				.tree_id()
				.map_err(|e| Error::backend("git reset", e))?
				.detach(),
		)),
		None => Ok(None),
	}
}

fn index_for_tree(
	repo: &gix::Repository,
	tree: Option<&gix::hash::ObjectId>,
) -> Result<gix::index::File> {
	match tree {
		Some(tree) => repo
			.index_from_tree(tree)
			.map_err(|e| Error::backend("git index", e)),
		None => Ok(gix::index::File::from_state(
			gix::index::State::new(repo.object_hash()),
			repo.index_path(),
		)),
	}
}

fn collect_stage_paths(
	repo: &GitRepo,
	requested: &BTreeSet<String>,
	all: bool,
) -> Result<BTreeSet<String>> {
	let untracked = if all || requested.contains("") {
		repo.ls_files(true, true)?
	} else {
		repo.ls_files_at_paths(true, true, requested)?
	};
	Ok(untracked.into_iter().collect())
}

fn normalize_stage_path(path: &str) -> String {
	let normalized = path.replace('\\', "/");
	let mut relative = normalized.as_str();
	while let Some(stripped) = relative.strip_prefix("./") {
		relative = stripped;
	}
	if relative == "." {
		String::new()
	} else {
		relative.trim_end_matches('/').to_owned()
	}
}

fn stage_path_matches(path: &str, wanted: &str) -> bool {
	wanted.is_empty() || path_matches(path, wanted)
}

fn remap_composed_index_paths(
	root: &Path,
	index: &gix::index::File,
	selected: BTreeSet<String>,
) -> BTreeSet<String> {
	let mut exact = BTreeSet::new();
	let mut by_composed = BTreeMap::new();
	let mut dir_by_composed: BTreeMap<String, String> = BTreeMap::new();
	for entry in index.entries() {
		let Ok(name) = entry.path(index).to_str() else {
			continue;
		};
		exact.insert(name.to_owned());
		by_composed
			.entry(precomposed(name).into_owned())
			.or_insert_with(|| name.to_owned());
		let mut start = 0;
		while let Some(slash) = name[start..].find('/') {
			let dir = &name[..start + slash];
			if !dir.is_empty() {
				dir_by_composed
					.entry(precomposed(dir).into_owned())
					.or_insert_with(|| dir.to_owned());
			}
			start += slash + 1;
		}
	}
	selected
		.into_iter()
		.map(|path| {
			if exact.contains(&path) {
				return path;
			}
			if let Some(alias) = by_composed.get(precomposed(&path).as_ref())
				&& alias != &path
			{
				let Ok(meta) = fs::symlink_metadata(root.join(&path)) else {
					return path;
				};
				let Ok(imeta) = fs::symlink_metadata(root.join(alias)) else {
					return path;
				};
				if same_worktree_file(&meta, &imeta) {
					return alias.clone();
				}
			}
			let composed = precomposed(&path);
			if let Some(alias_dir) = dir_by_composed.get(composed.as_ref())
				&& alias_dir != &path
			{
				let Ok(meta) = fs::symlink_metadata(root.join(&path)) else {
					return path;
				};
				let Ok(imeta) = fs::symlink_metadata(root.join(alias_dir)) else {
					return path;
				};
				if same_worktree_file(&meta, &imeta) {
					return alias_dir.clone();
				}
			}
			path
		})
		.collect()
}

fn precompose_unicode_enabled(repo: &gix::Repository) -> bool {
	repo
		.config_snapshot()
		.boolean("core.precomposeUnicode")
		.unwrap_or(false)
}

fn precomposed(path: &str) -> std::borrow::Cow<'_, str> {
	gix_utils::str::precompose(std::borrow::Cow::Borrowed(path))
}

#[cfg(unix)]
fn same_worktree_file(left: &fs::Metadata, right: &fs::Metadata) -> bool {
	use std::os::unix::fs::MetadataExt;
	left.dev() == right.dev() && left.ino() == right.ino()
}

#[cfg(not(unix))]
#[allow(clippy::missing_const_for_fn, reason = "matches non-const unix signature")]
fn same_worktree_file(_: &fs::Metadata, _: &fs::Metadata) -> bool {
	false
}

/// The new index entry for a staged path.
struct StagedEntry {
	path: BString,
	stat: gix::index::entry::Stat,
	id:   gix::ObjectId,
	mode: gix::index::entry::Mode,
}

/// What staging a path does to its index entries.
enum Staged {
	/// Replace them with this entry.
	Entry(StagedEntry),
	/// Drop them: the path vanished or is untrackable (socket), as `git add`
	/// would.
	Removed,
	/// Leave them: a plain directory.
	Kept,
}

/// Write the filtered worktree content at `path` into the object database.
fn stage_one(
	root: &Path,
	filter: &mut gix::filter::Pipeline<'_>,
	filter_index: &gix::index::State,
	path: &str,
	staging_started: u64,
) -> Result<Staged> {
	use gix::objs::tree::EntryKind;
	let rela_path = path.as_bytes().as_bstr();
	// Stat before reading, as `git add` does, so the entry keeps a valid stat
	// cache: a write landing after the stat changes the file's stat and later
	// status calls re-hash it. A file last changed in the second staging
	// began could change again within that second and keep its stat, so its
	// stat is not recorded and the next status compares contents instead.
	let stat = gix::index::fs::Metadata::from_path_no_follow(&root.join(path))
		.ok()
		.and_then(|metadata| gix::index::entry::Stat::from_fs(&metadata).ok())
		.filter(|stat| u64::from(stat.mtime.secs) < staging_started)
		.unwrap_or_default();
	let Some((id, kind, _)) = filter
		.worktree_file_to_object(rela_path, filter_index)
		.map_err(|err| Error::backend("git add", err))?
	else {
		return Ok(Staged::Removed);
	};
	let mode = match kind {
		EntryKind::Blob => gix::index::entry::Mode::FILE,
		EntryKind::BlobExecutable => gix::index::entry::Mode::FILE_EXECUTABLE,
		EntryKind::Link => gix::index::entry::Mode::SYMLINK,
		EntryKind::Commit => gix::index::entry::Mode::COMMIT,
		EntryKind::Tree => return Ok(Staged::Kept),
	};
	Ok(Staged::Entry(StagedEntry { path: rela_path.to_owned(), stat, id, mode }))
}

fn copy_index_paths(dest: &mut gix::index::File, source: &gix::index::File, files: &[String]) {
	let all = files.is_empty();
	dest.remove_entries(|_, path, _| {
		all || files
			.iter()
			.any(|wanted| path_matches(&path.to_str_lossy(), wanted))
	});
	for entry in source.entries() {
		let path = entry.path(source);
		if all
			|| files
				.iter()
				.any(|wanted| path_matches(&path.to_str_lossy(), wanted))
		{
			dest.dangerously_push_entry(entry.stat, entry.id, entry.flags, entry.mode, path);
		}
	}
	dest.sort_entries();
}

#[derive(Default)]
struct TreeNode {
	files: Vec<(BString, gix::index::entry::Mode, gix::hash::ObjectId)>,
	dirs:  BTreeMap<BString, Self>,
}

/// Refuse to serialize `index` while any entry is still at a conflict stage.
/// A tree can store only stage 0; dropping stages 1-3 deletes that path.
pub(super) fn reject_unmerged_index(index: &gix::index::File, context: &'static str) -> Result<()> {
	let mut paths = BTreeSet::new();
	for entry in index.entries() {
		if entry.stage() != gix::index::entry::Stage::Unconflicted {
			paths.insert(entry.path(index).to_str_lossy().into_owned());
		}
	}
	if paths.is_empty() {
		return Ok(());
	}
	Err(Error::backend(
		context,
		format!(
			"the index has unmerged entries: {}",
			paths.into_iter().collect::<Vec<_>>().join(", ")
		),
	))
}

fn write_index_tree(
	repo: &gix::Repository,
	index: &gix::index::File,
) -> Result<gix::hash::ObjectId> {
	// Filtering to stage 0 would omit a path that exists only as conflict
	// stages and delete it from the tree. `git write-tree` refuses instead.
	reject_unmerged_index(index, "git write-tree")?;
	let mut root = TreeNode::default();
	for entry in index
		.entries()
		.iter()
		.filter(|e| e.stage() == gix::index::entry::Stage::Unconflicted)
	{
		let path = entry.path(index).as_bytes();
		if entry.mode == gix::index::entry::Mode::DIR {
			// A sparse-directory entry already carries the collapsed subtree
			// object for its path (which ends in `/`). Insert that tree id as a
			// single directory entry instead of expanding every out-of-cone
			// leaf: expanding re-serializes the whole excluded tree on every
			// commit and splits the path into an empty trailing filename.
			let collapsed = path.strip_suffix(b"/").unwrap_or(path);
			insert_tree_entry(&mut root, collapsed, entry.mode, entry.id);
		} else {
			insert_tree_entry(&mut root, path, entry.mode, entry.id);
		}
	}
	write_tree_node(repo, root)
}

fn insert_tree_entry(
	root: &mut TreeNode,
	path: &[u8],
	mode: gix::index::entry::Mode,
	id: gix::hash::ObjectId,
) {
	let parts: Vec<&[u8]> = path.split(|b| *b == b'/').collect();
	let mut node = root;
	for part in &parts[..parts.len().saturating_sub(1)] {
		node = node.dirs.entry(BString::from(*part)).or_default();
	}
	if let Some(name) = parts.last() {
		node.files.push((BString::from(*name), mode, id));
	}
}

fn write_tree_node(repo: &gix::Repository, node: TreeNode) -> Result<gix::hash::ObjectId> {
	let mut entries = Vec::with_capacity(node.files.len() + node.dirs.len());
	for (name, mode, oid) in node.files {
		let mode = gix::objs::tree::EntryMode::try_from(mode.bits())
			.map_err(|m| Error::backend("git write-tree", format!("invalid mode {m:o}")))?;
		entries.push(gix::objs::tree::Entry { mode, filename: name, oid });
	}
	for (name, child) in node.dirs {
		entries.push(gix::objs::tree::Entry {
			mode:     gix::objs::tree::EntryKind::Tree.into(),
			filename: name,
			oid:      write_tree_node(repo, child)?,
		});
	}
	entries.sort();
	repo
		.write_object(&gix::objs::Tree { entries })
		.map(|id| id.detach())
		.map_err(|e| Error::backend("git write-tree", e))
}

fn resolve_checkout_target(
	repo: &gix::Repository,
	rev: &str,
) -> Result<(gix::hash::ObjectId, Option<String>)> {
	let branch = if rev.starts_with("refs/heads/") {
		Some(rev.to_owned())
	} else {
		let full = format!("refs/heads/{rev}");
		repo
			.try_find_reference(&full)
			.map_err(|e| Error::backend("git checkout", e))?
			.map(|_| full)
	};
	Ok((resolve_commit(repo, branch.as_deref().unwrap_or(rev))?, branch))
}

fn checkout_tree(
	owner: &GitRepo,
	repo: &gix::Repository,
	commit: gix::hash::ObjectId,
	overwrite: bool,
) -> Result<()> {
	let tree = commit_tree(repo, &commit)?;
	let mut target = repo
		.index_from_tree(&tree)
		.map_err(|e| Error::backend("git checkout", e))?;
	let current = load_index_or_head(repo, "git checkout")?;
	let conflicts = checkout_conflicts(owner.root(), repo, &current, &target)?;
	if !overwrite && !conflicts.is_empty() {
		return Err(Error::Conflict { paths: conflicts });
	}
	let mut collisions = Vec::new();
	for entry in target.entries() {
		let path = entry.path(&target).to_str_lossy().into_owned();
		if current.entry_by_path(path.as_bytes().as_bstr()).is_none()
			&& fs::symlink_metadata(owner.root().join(&path)).is_ok()
		{
			collisions.push(path);
		}
	}
	if !collisions.is_empty() {
		return Err(Error::Conflict { paths: collisions });
	}
	let target_paths: BTreeSet<String> = target
		.entries()
		.iter()
		.map(|e| e.path(&target).to_str_lossy().into_owned())
		.collect();
	for entry in current.entries() {
		let path = entry.path(&current).to_str_lossy();
		if !target_paths.contains(path.as_ref())
			&& let Some(full) = worktree_leaf(owner.root(), &path)?
			&& fs::symlink_metadata(&full).is_ok()
		{
			fs::remove_file(full)?;
		}
	}
	let mut opts = repo
		.checkout_options(gix::worktree::stack::state::attributes::Source::IdMapping)
		.map_err(|e| Error::backend("git checkout", e))?;
	opts.overwrite_existing = true;
	let progress = gix::progress::Discard;
	let interrupt = std::sync::atomic::AtomicBool::new(false);
	gix::worktree::state::checkout(
		&mut target,
		owner.root(),
		repo
			.objects
			.clone()
			.into_arc()
			.map_err(|e| Error::backend("git checkout", e))?,
		&progress,
		&progress,
		&interrupt,
		opts,
	)
	.map_err(|e| Error::backend("git checkout", with_causes(&e)))?;
	target
		.write(INDEX_WRITE)
		.map_err(|e| Error::backend("git checkout", e))
}

fn checkout_conflicts(
	root: &Path,
	repo: &gix::Repository,
	current: &gix::index::File,
	target: &gix::index::File,
) -> Result<Vec<String>> {
	let mut conflicts = Vec::new();
	let mut filter = WorktreeFilter::staging(repo, "git checkout")?;
	for entry in current.entries() {
		let path = entry.path(current).to_str_lossy().into_owned();
		let target_entry = target.entry_by_path(path.as_bytes().as_bstr());
		if target_entry.is_some_and(|e| e.id == entry.id && e.mode == entry.mode) {
			continue;
		}
		if worktree_id(repo, &mut filter, root, &path, entry.mode)? != Some(entry.id) {
			conflicts.push(path);
		}
	}
	conflicts.sort();
	conflicts.dedup();
	Ok(conflicts)
}

/// Blob id the worktree entry at repo-relative `path` would be staged as —
/// regular files pass through the clean filters, so a CRLF checkout under
/// `core.autocrlf` matches its LF blob — or `None` when it is missing.
fn worktree_id(
	repo: &gix::Repository,
	filter: &mut WorktreeFilter<'_>,
	root: &Path,
	path: &str,
	mode: gix::index::entry::Mode,
) -> Result<Option<gix::hash::ObjectId>> {
	let absolute = root.join(path);
	if !absolute.exists() && fs::symlink_metadata(&absolute).is_err() {
		return Ok(None);
	}
	let data = if mode == gix::index::entry::Mode::SYMLINK {
		fs::read_link(&absolute)?
			.to_string_lossy()
			.into_owned()
			.into_bytes()
	} else {
		filter.worktree_to_git(path, fs::read(&absolute)?)?
	};
	Ok(Some(
		gix::objs::compute_hash(repo.object_hash(), gix::objs::Kind::Blob, &data)
			.map_err(|e| Error::backend("git checkout", e))?,
	))
}

fn write_head(path: &Path, symbolic: Option<&str>, id: gix::hash::ObjectId) -> Result<()> {
	fs::write(path, match symbolic {
		Some(name) => format!("ref: {name}\n"),
		None => format!("{}\n", id.to_hex()),
	})?;
	Ok(())
}

fn update_current_head(repo: &gix::Repository, path: &Path, id: gix::hash::ObjectId) -> Result<()> {
	let content = fs::read_to_string(path).unwrap_or_default();
	if let Some(name) = content.trim().strip_prefix("ref: ") {
		update_reference(
			repo,
			"git reset",
			name,
			id,
			gix::refs::transaction::PreviousValue::Any,
			"reset: moving to target",
			false,
		)?;
	} else {
		fs::write(path, format!("{}\n", id.to_hex()))?;
	}
	Ok(())
}

fn restore_index_paths(
	root: &Path,
	repo: &gix::Repository,
	index: &gix::index::File,
	files: &[String],
) -> Result<()> {
	let mut filter = WorktreeFilter::staging(repo, "git restore")?;
	for entry in index.entries() {
		let path = entry.path(index).to_str_lossy();
		if files.is_empty() || files.iter().any(|wanted| path_matches(&path, wanted)) {
			let object = repo
				.find_object(entry.id)
				.map_err(|e| Error::backend("git restore", e))?;
			let mut blob = object
				.try_into_blob()
				.map_err(|e| Error::backend("git restore", e))?;
			write_worktree_blob(root, &mut filter, &path, entry.mode, blob.take_data())?;
		}
	}
	Ok(())
}

fn path_matches(path: &str, wanted: &str) -> bool {
	let wanted = wanted.trim_end_matches('/');
	path == wanted
		|| path
			.strip_prefix(wanted)
			.is_some_and(|r| r.starts_with('/'))
}

fn set_config_file(path: &Path, key: &str, value: &str) -> Result<()> {
	let mut config = if path.exists() {
		gix::config::File::from_path_no_includes(path.to_owned(), gix::config::Source::Local)
			.map_err(|e| Error::backend("git config", e))?
	} else {
		gix::config::File::default()
	};
	config
		.set_raw_value(key, value)
		.map_err(|e| Error::backend("git config", e))?;
	let mut bytes = Vec::new();
	config.write_to(&mut bytes)?;
	fs::write(path, bytes)?;
	Ok(())
}

/// Paths whose entry differs between `left` and `right` (blob id or mode), or
/// that exist on only one side.
fn index_diff_paths(left: &gix::index::File, right: &gix::index::File) -> BTreeSet<BString> {
	let mut paths = BTreeSet::new();
	for entry in left.entries() {
		let entry_path = entry.path(left);
		if right
			.entry_by_path(entry_path)
			.is_none_or(|other| other.id != entry.id || other.mode != entry.mode)
		{
			paths.insert(entry_path.to_owned());
		}
	}
	for entry in right.entries() {
		let entry_path = entry.path(right);
		if left.entry_by_path(entry_path).is_none() {
			paths.insert(entry_path.to_owned());
		}
	}
	paths
}

/// Point the stat cache of every index entry outside `dirty` at the file now
/// under `root`, so entries whose content matches the index read as clean.
fn refresh_clean_index_stats(
	index: &mut gix::index::File,
	root: &Path,
	dirty: &BTreeSet<BString>,
) -> Result<()> {
	for (entry, entry_path) in index.entries_mut_with_paths() {
		if dirty.contains(entry_path) {
			continue;
		}
		let Ok(metadata) =
			gix::index::fs::Metadata::from_path_no_follow(&root.join(entry_path.to_path_lossy()))
		else {
			continue;
		};
		entry.stat = gix::index::entry::Stat::from_fs(&metadata)
			.map_err(|err| Error::backend("git worktree add", err))?;
	}
	Ok(())
}

fn collect_clone_reconciliation_paths(
	repo: &gix::Repository,
) -> Result<(BTreeSet<BString>, BTreeSet<BString>)> {
	let platform = status_with_fresh_index(repo, "git worktree add")?
		.untracked_files(gix::status::UntrackedFiles::Files);
	let iter = platform
		.into_iter(std::iter::empty::<gix::bstr::BString>())
		.map_err(|err| Error::backend("git worktree add", err))?;
	let mut dirty_tracked = BTreeSet::new();
	let mut untracked = BTreeSet::new();
	for item in iter {
		let item = item.map_err(|err| Error::backend("git worktree add", err))?;
		let gix::status::Item::IndexWorktree(change) = item else {
			continue;
		};
		use gix::status::index_worktree;
		match change {
			index_worktree::Item::Modification { rela_path, status, .. }
				if !matches!(
					status,
					gix::status::plumbing::index_as_worktree::EntryStatus::NeedsUpdate(_)
				) =>
			{
				dirty_tracked.insert(rela_path);
			},
			index_worktree::Item::DirectoryContents { entry, .. }
				if entry.status == gix::dir::entry::Status::Untracked =>
			{
				untracked.insert(entry.rela_path);
			},
			index_worktree::Item::Rewrite { source, dirwalk_entry, .. } => {
				dirty_tracked.insert(dirwalk_entry.rela_path);
				match source {
					index_worktree::RewriteSource::RewriteFromIndex { source_rela_path, .. } => {
						dirty_tracked.insert(source_rela_path);
					},
					index_worktree::RewriteSource::CopyFromDirectoryEntry {
						source_dirwalk_entry,
						..
					} => {
						untracked.insert(source_dirwalk_entry.rela_path);
					},
				}
			},
			_ => {},
		}
	}
	Ok((dirty_tracked, untracked))
}

/// `path` with symlinks resolved, for a path that may not exist yet: the
/// nearest existing ancestor is canonicalized and the rest appended.
fn canonical_target(path: &Path) -> Result<PathBuf> {
	let absolute = std::path::absolute(path)?;
	let mut existing = absolute.as_path();
	let mut rest = Vec::new();
	loop {
		match fs::canonicalize(existing) {
			Ok(canonical) => {
				return Ok(rest
					.iter()
					.rev()
					.fold(canonical, |acc, part| acc.join(part)));
			},
			Err(err) if err.kind() == io::ErrorKind::NotFound => {
				let (Some(parent), Some(name)) = (existing.parent(), existing.file_name()) else {
					return Err(err.into());
				};
				rest.push(name.to_os_string());
				existing = parent;
			},
			Err(err) => return Err(err.into()),
		}
	}
}

/// Whether `name` is a dotenv file (`.env`, `.env.local`, …).
fn is_dotenv(name: &OsStr) -> bool {
	name
		.to_str()
		.is_some_and(|name| name == ".env" || name.starts_with(".env."))
}

/// Whether `dir` is a directory a clone cannot relocate, as its files name
/// their own path: a Python virtual environment (`pyvenv.cfg`) or a build
/// directory holding `CMakeCache.txt`.
fn is_nonrelocatable_dir(dir: &Path) -> bool {
	dir.join("pyvenv.cfg").is_file() || dir.join("CMakeCache.txt").is_file()
}

/// Drop source-bound environments and untracked dotenv secrets from a fresh
/// clone, never following symlinks or walking Git metadata. `index` is the
/// source index the clone carries; a dotenv file it tracks stays. Return the
/// removed directory paths so target-tracked entries can be checked out even
/// when both indexes agree.
fn prune_nonrelocatable_clone_dirs(
	root: &Path,
	index: &gix::index::File,
) -> Result<BTreeSet<PathBuf>> {
	let mut excluded = BTreeSet::new();
	let mut pending = vec![root.to_path_buf()];
	while let Some(dir) = pending.pop() {
		let marked = is_nonrelocatable_dir(&dir);
		if marked && dir != root {
			force_remove(root, &dir)?;
			excluded.insert(
				dir.strip_prefix(root)
					.expect("cloned directory is under root")
					.to_path_buf(),
			);
			continue;
		}
		for entry in fs::read_dir(&dir)? {
			let entry = entry?;
			if entry.file_name() == ".git" {
				continue;
			}
			let file_type = entry.file_type()?;
			if marked {
				force_remove(root, &entry.path())?;
			} else if file_type.is_dir() {
				pending.push(entry.path());
			} else if is_dotenv(&entry.file_name()) {
				let path = entry.path();
				let relative = path.strip_prefix(root).expect("cloned entry is under root");
				let tracked = gix::path::into_bstr(relative).is_ok_and(|key| {
					index
						.entry_by_path(&gix::path::to_unix_separators_on_windows(key))
						.is_some()
				});
				if !tracked {
					force_remove(root, &path)?;
				}
			}
		}
		if marked {
			excluded.insert(PathBuf::new());
		}
	}
	Ok(excluded)
}

/// Carry one live source path without following symlinks, including a
/// deletion. Used both by ordinary-checkout seeding and by tracked files
/// restored after clone exclusions. Git does not see a path behind a
/// symlinked or non-directory ancestor, so in the source such a path is
/// deleted. In the new tree, an ancestor that is not a real directory where
/// the source has one (a tracked file or symlink the source replaced with a
/// directory) is replaced, never followed, and a path the source turned into
/// a directory loses the file or symlink it was.
fn copy_worktree_path(source: &Path, target: &Path, relative: &gix::bstr::BStr) -> Result<()> {
	let relative = relative.to_path_lossy();
	let src = source.join(&relative);
	let dst = target.join(&relative);
	let found = if replace_target_ancestors(source, target, &relative)? {
		fs::symlink_metadata(&src)
	} else {
		Err(std::io::ErrorKind::NotFound.into())
	};
	match found {
		Ok(meta) if meta.file_type().is_symlink() => {
			remove_existing(&dst)?;
			if let Some(parent) = dst.parent() {
				fs::create_dir_all(parent)?;
			}
			copy_symlink(&src, &dst)?;
		},
		Ok(meta) if meta.is_file() => {
			remove_existing(&dst)?;
			if let Some(parent) = dst.parent() {
				fs::create_dir_all(parent)?;
			}
			fs::copy(&src, &dst)?;
		},
		// The entries below it are carried one by one; what the path was in
		// the new tree, if not a directory, goes.
		Ok(meta) if meta.is_dir() => {
			if fs::symlink_metadata(&dst).is_ok_and(|meta| !meta.is_dir()) {
				remove_existing(&dst)?;
			}
		},
		Ok(_) => {},
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
			if !behind_link(target, &relative)? {
				remove_existing(&dst)?;
				prune_empty_parents(target, dst.parent(), &BTreeSet::new())?;
			}
		},
		Err(err) => return Err(err.into()),
	}
	Ok(())
}

/// Walks the directories between each root and the last component of
/// `relative`. Returns `false` when one of the source's is a symlink, not a
/// directory, or missing, so git sees the path as deleted. Until then, each
/// target ancestor that is a file or symlink where the source has a real
/// directory is removed, so the path is written below a real directory and
/// never through a link.
fn replace_target_ancestors(source: &Path, target: &Path, relative: &Path) -> Result<bool> {
	let Some(parent) = relative.parent() else {
		return Ok(true);
	};
	let (mut src_dir, mut dst_dir) = (source.to_path_buf(), target.to_path_buf());
	let mut dst_present = true;
	for component in parent.components() {
		src_dir.push(component);
		match fs::symlink_metadata(&src_dir) {
			Ok(meta) if meta.is_dir() => {},
			Ok(_) => return Ok(false),
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
			Err(err) => return Err(err.into()),
		}
		if !dst_present {
			continue;
		}
		dst_dir.push(component);
		match fs::symlink_metadata(&dst_dir) {
			Ok(meta) if meta.is_dir() => {},
			Ok(_) => {
				remove_existing(&dst_dir)?;
				dst_present = false;
			},
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => dst_present = false,
			Err(err) => return Err(err.into()),
		}
	}
	Ok(true)
}

/// Whether a directory between `root` and the last component of `relative`
/// is a symlink or not a directory, so `relative` cannot be reached below
/// `root` without leaving it. A missing ancestor ends the check: nothing
/// lies beyond it.
fn behind_link(root: &Path, relative: &Path) -> std::io::Result<bool> {
	let Some(parent) = relative.parent() else {
		return Ok(false);
	};
	let mut current = root.to_path_buf();
	for component in parent.components() {
		current.push(component);
		match fs::symlink_metadata(&current) {
			Ok(meta) if meta.is_dir() => {},
			Ok(_) => return Ok(true),
			Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
			Err(err) => return Err(err),
		}
	}
	Ok(false)
}

fn git_metadata_path(path: &Path) -> Cow<'_, str> {
	let display = path.to_string_lossy();
	if cfg!(windows) {
		Cow::Owned(display.replace('\\', "/"))
	} else {
		display
	}
}

/// `err` followed by its causes: gix's checkout errors name the operation but
/// keep the OS error in their source.
fn with_causes(err: &dyn std::error::Error) -> String {
	let mut message = err.to_string();
	let mut cause = err.source();
	while let Some(err) = cause {
		message.push_str(": ");
		message.push_str(&err.to_string());
		cause = err.source();
	}
	message
}

/// Give the owner access to each directory from `root` down to the parent
/// of `path`, without following symlinks; `open` caches directories already
/// handled. Returns false, without touching anything further, at the first
/// ancestor that is missing or not a real directory.
fn unlock_parents(root: &Path, path: &Path, open: &mut HashSet<PathBuf>) -> Result<bool> {
	let pending: Vec<_> = path
		.ancestors()
		.skip(1)
		.take_while(|dir| dir.starts_with(root) && !open.contains(*dir))
		.collect();
	for dir in pending.into_iter().rev() {
		if !unlock_dir(dir)? {
			return Ok(false);
		}
		open.insert(dir.to_path_buf());
	}
	Ok(true)
}

/// [`remove_existing`] inside the disposable clone at `root`. The clone
/// copies the source's permission bits, so a refused removal is retried once
/// after giving the owner access to the directories leading to and inside
/// `path`.
fn force_remove(root: &Path, path: &Path) -> Result<()> {
	let err = match remove_existing(path) {
		Err(Error::Io(err)) if err.kind() == std::io::ErrorKind::PermissionDenied => err,
		result => return result,
	};
	if !unlock_parents(root, path, &mut HashSet::new())? {
		return Err(err.into());
	}
	unlock_tree(path)?;
	remove_existing(path)
}

/// [`unlock_dir`] `dir` and every directory below it, never entering symlinks.
fn unlock_tree(dir: &Path) -> Result<()> {
	if unlock_dir(dir)? {
		for entry in fs::read_dir(dir)? {
			let entry = entry?;
			if entry.file_type()?.is_dir() {
				unlock_tree(&entry.path())?;
			}
		}
	}
	Ok(())
}

/// Add owner read, write and search permission to the directory at `path`,
/// without following symlinks; off Unix, directory permission bits do not
/// restrict removal. Returns whether `path` is a directory.
fn unlock_dir(path: &Path) -> Result<bool> {
	match fs::symlink_metadata(path) {
		Ok(meta) if meta.is_dir() => {
			#[cfg(unix)]
			{
				use std::os::unix::fs::PermissionsExt;
				let mode = meta.permissions().mode();
				if mode & 0o700 != 0o700 {
					fs::set_permissions(path, fs::Permissions::from_mode(mode | 0o700))?;
				}
			}
			Ok(true)
		},
		Ok(_) => Ok(false),
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
		Err(err) => Err(err.into()),
	}
}

/// File a running [`GitRepo::worktree_add`] keeps locked in the new
/// registration's administrative directory until the add finishes. Its first
/// line records the tree directory the add made (`tree <dev> <ino> <token>`,
/// see [`TreeMark`], or `tree -` before there is one or where it cannot be
/// marked), its second what the add wrote to the registration's `HEAD`
/// (`head <value>`), and the rest is exactly what the add wrote to `locked`.
/// A registration holding it unlocked is an add that died before it
/// finished.
const ADD_IN_PROGRESS: &str = "omp-add-in-progress";

/// What `git worktree add` writes to a new registration's `locked` file while
/// it fills the tree, so `git worktree prune` leaves the registration alone.
const LOCK_WHILE_ADDING: &str = "initializing\n";

/// A linked worktree's registration from its first write until
/// [`GitRepo::worktree_add`] finishes. It appears in `worktrees/` whole and
/// locked, as git locks it (with the caller's reason, or git's
/// `initializing`), and holds [`ADD_IN_PROGRESS`] locked by this process
/// where the filesystem can lock it. Dropped before [`Self::finish`], it
/// removes the tree and the registration.
struct PendingWorktree {
	path:     PathBuf,
	/// The registration: `worktrees/<id>` of the common dir, or, until
	/// [`Self::begin`] moves it there, its staging beside `worktrees/`.
	admin:    PathBuf,
	/// The common dir, whose registration lock `Drop` takes to delete the
	/// registration.
	common:   PathBuf,
	/// The registration lock [`Self::begin`] holds while it writes the
	/// registration. The lock is not reentrant: a failure in `begin` drops
	/// the pending worktree while `begin` holds it, and `Drop` deletes the
	/// registration under this guard instead of waiting for the lock again.
	guard:    Option<omp_iso::worktree_registration::RegistrationGuard>,
	/// Whether [`Self::begin`] ran without the registration lock, where the
	/// filesystem answered `ENOLCK` ([`lock_registrations`]).
	unlocked: bool,
	/// What `locked` holds while the add runs.
	locked:   String,
	/// What the registration's `HEAD` holds, without its final newline.
	head:     String,
	/// The locked marker; `None` where the filesystem cannot lock, so no later
	/// add can take this registration for an abandoned one.
	marker:   Option<fs::File>,
	/// The mode of the empty directory that was at `path` before the add (or
	/// behind a link there), which is left there, empty, with that mode;
	/// `None` when the add made the directory.
	existed:  Option<fs::Permissions>,
	/// The directory a link the caller had at `path` led to when the add
	/// found it empty, set by the add. A failed add keeps the link and
	/// empties that directory alone; a directory the link, or that
	/// directory's old path, leads to later is never touched. `None` where no
	/// link was there, or off Linux.
	linked:   Option<LinkedDir>,
	finished: bool,
}

impl PendingWorktree {
	/// Registers `path` as a linked worktree of `common` at `head` and makes
	/// its tree directory. With `lock`, the lock is the caller's from the
	/// start, as `git worktree add --lock --reason <lock>` writes it: git's
	/// `write_file` completes non-empty content that lacks a final newline
	/// with one, and writes an empty reason as an empty file.
	///
	/// The registration is written under the repository's registration lock
	/// (`omp_iso::worktree_registration`): a `git worktree add` of omp's
	/// rcopy backend, which holds that lock, reads every registration and
	/// dies on one still being written (its `commondir` there but empty).
	/// It is written whole, `locked` first, in a staging directory beside
	/// `worktrees/`, where git looks for no registration, and moved into
	/// `worktrees/` by one rename that replaces nothing
	/// ([`publish_registration`]). Git's own `git worktree prune`, which
	/// takes no omp lock (git 2.54 and later start one in the background
	/// after a commit), removes at once a registration that has neither
	/// `locked` nor `gitdir`; one made in place could go between its `mkdir`
	/// and its `locked`. Where the filesystem has no locks at all
	/// ([`lock_registrations`]), the add runs without the lock, as git's.
	fn begin(path: &Path, common: &Path, head: &str, lock: Option<&str>) -> Result<Self> {
		let registration = lock_registrations(common)?;
		sweep_staged_registrations(common);
		let admin = common.join(staged_registration_name());
		fs::create_dir(&admin)?;
		let locked = lock_text(lock);
		let mut pending = Self {
			path: path.to_path_buf(),
			admin,
			common: common.to_path_buf(),
			unlocked: registration.is_none(),
			guard: registration,
			locked,
			head: head.to_owned(),
			marker: None,
			existed: fs::metadata(path)
				.ok()
				.filter(fs::Metadata::is_dir)
				.map(|meta| meta.permissions()),
			linked: None,
			finished: false,
		};
		#[cfg(test)]
		test_hooks::registration_dir_made(&pending.admin);
		pending.write_registration()?;
		// On Unix the marker goes into the staging, locked, before the rename,
		// so the registration is never in `worktrees/` without it: an add
		// killed after the rename leaves one the reclaim takes. Elsewhere a
		// directory holding an open file cannot be renamed, and no reclaim
		// runs; there the marker goes in closed and unlocked, and its locked
		// replacement follows the rename.
		#[cfg(unix)]
		{
			pending.marker = lock_marker(&pending.admin, &pending.record(None))?;
		}
		// Elsewhere the marker goes in unlocked, closed, and is locked after
		// the rename: an intact marker already makes the reclaim refuse.
		#[cfg(not(unix))]
		fs::write(pending.admin.join(ADD_IN_PROGRESS), pending.record(None))?;
		match publish_registration(common, path, &pending.admin) {
			Ok(admin) => pending.admin = admin,
			// No rename here replaces nothing: made in place, as git makes it.
			Err(err) if err.kind() == io::ErrorKind::Unsupported => {
				if let Some(marker) = pending.marker.take() {
					release(marker);
				}
				fs::remove_dir_all(&pending.admin)?;
				pending.admin = make_registration_in_place(common, path)?;
				// `locked` and the marker first, as before the rename.
				fs::write(pending.admin.join("locked"), &pending.locked)?;
				pending.marker = lock_marker(&pending.admin, &pending.record(None))?;
				pending.write_registration()?;
			},
			Err(err) => return Err(err.into()),
		}
		if pending.marker.is_none() {
			pending.marker = lock_marker(&pending.admin, &pending.record(None))?;
			// No lock here: no marker either, as before.
			#[cfg(not(unix))]
			if pending.marker.is_none() {
				let _ = fs::remove_file(pending.admin.join(ADD_IN_PROGRESS));
			}
		}
		pending.guard = None;
		pending.make_tree()?;
		Ok(pending)
	}

	/// The note for the caller of an add that ran without the registration
	/// lock, so that a kernel out of lock records is seen: `ENOLCK` also means
	/// that ([`lock_registrations`]).
	fn unlocked_note(&self) -> Option<String> {
		#[cfg(unix)]
		let why = "flock answered ENOLCK (no lock daemon on this filesystem, or the kernel is out \
		           of lock records)";
		#[cfg(not(unix))]
		let why = "the filesystem refuses file locks";
		self.unlocked.then(|| {
			format!(
				"the worktree registration was written without the repository's registration lock: \
				 {why}"
			)
		})
	}

	/// Writes the registration's files into [`Self::admin`]: `locked` first,
	/// as git's own add writes it, then `gitdir`, `commondir` and `HEAD`.
	fn write_registration(&self) -> Result<()> {
		fs::write(self.admin.join("locked"), &self.locked)?;
		fs::write(
			self.admin.join("gitdir"),
			format!("{}\n", git_metadata_path(&self.path.join(".git"))),
		)?;
		fs::write(self.admin.join("commondir"), "../..\n")?;
		fs::write(self.admin.join("HEAD"), format!("{}\n", self.head))?;
		Ok(())
	}

	/// The marker's content for a tree directory marked `mark`.
	fn record(&self, mark: Option<&TreeMark>) -> String {
		let tree = match mark {
			Some(TreeMark { dev, ino, token }) => format!("tree {dev} {ino} {token}"),
			None => "tree -".to_owned(),
		};
		format!("{tree}\nhead {}\n{}", self.head, self.locked)
	}

	/// Makes the tree directory (an empty one already there is kept), marks
	/// it and records the mark in the marker before anything is written into
	/// it, so a later add can tell it from a directory someone made in its
	/// place.
	fn make_tree(&self) -> Result<()> {
		fs::create_dir_all(&self.path)?;
		let Some(marker) = &self.marker else {
			return Ok(());
		};
		let record = self.record(mark_tree(&self.path).as_ref());
		let mut file = marker;
		io::Seek::seek(&mut file, io::SeekFrom::Start(0))?;
		io::Write::write_all(&mut file, record.as_bytes())?;
		marker.set_len(record.len() as u64)?;
		Ok(())
	}

	/// Writes the tree's `.git`, which names the registration.
	fn link(&self) -> Result<()> {
		fs::create_dir_all(&self.path)?;
		fs::write(self.path.join(".git"), format!("gitdir: {}\n", git_metadata_path(&self.admin)))?;
		Ok(())
	}

	/// Clears the tree of a failed attempt and marks it afresh, keeping the
	/// registration for the next attempt. A clone copies the source root's
	/// mode onto the tree, which can leave it unwritable. A directory that
	/// was there before the add (it can be a mount point) stays, emptied,
	/// and gets the mode it had back where the attempt changed it; one the
	/// attempt removed is made again with that mode (a new inode). One the
	/// add made goes, and is made again as the add first made it.
	fn reset_tree(&self) -> Result<()> {
		// Through a link the caller put there: the link stays, and only the
		// directory it led to when the add found it empty is emptied.
		if let Some(linked) = &self.linked {
			linked.empty()?;
			return self.make_tree();
		}
		let is_dir = fs::symlink_metadata(&self.path).is_ok_and(|meta| meta.is_dir());
		match &self.existed {
			Some(mode) if is_dir => {
				restore_mode(&self.path, mode)?;
				remove_contents(&self.path)?;
			},
			Some(mode) => {
				if !is_symlink(&self.path) {
					force_remove(&self.path, &self.path)?;
				}
				fs::create_dir_all(&self.path)?;
				restore_mode(&self.path, mode)?;
			},
			None => force_remove(&self.path, &self.path)?,
		}
		self.make_tree()
	}

	/// Ends the add. The add counts as finished from here on, so nothing that
	/// fails below removes the worktree; git too only warns when it cannot
	/// remove its lock. The marker goes first, emptied before it is removed so
	/// that even a marker that cannot be removed records nothing a later add
	/// would act on; then `locked`, unless the caller asked for a lock.
	/// Returns a note for each step that failed.
	fn finish(&mut self, lock: Option<&str>) -> Vec<String> {
		self.finished = true;
		let mut notes = Vec::new();
		if let Some(marker) = self.marker.take() {
			let path = self.admin.join(ADD_IN_PROGRESS);
			let emptied = marker.set_len(0);
			if let Err(err) = fs::remove_file(&path) {
				notes.push(match emptied {
					Ok(()) => format!("could not remove the emptied {}: {err}", path.display()),
					Err(empty) => {
						format!("could not remove or empty {}: {err}; {empty}", path.display())
					},
				});
			}
			release(marker);
		}
		clear_tree_mark(&self.path);
		if lock.is_none()
			&& let Err(err) = remove_existing(&self.admin.join("locked"))
		{
			notes.push(format!(
				"worktree {} is still locked: could not remove {}: {err}",
				self.path.display(),
				self.admin.join("locked").display()
			));
		}
		notes
	}
}

impl Drop for PendingWorktree {
	/// An add that returns before it finished removes what it made: the tree
	/// (an empty directory again where one was) and the registration. The
	/// registration is deleted under the repository's registration lock:
	/// the one [`Self::begin`] still holds when it fails, else taken here
	/// ([`lock_registrations`]). Where that lock cannot be had, the
	/// registration stays, still locked, as an interrupted add leaves it.
	/// The marker is released last, so no reclaim can take the registration
	/// while it is still there.
	fn drop(&mut self) {
		if self.finished {
			return;
		}
		// A link the caller had there stays, and only the directory it led to
		// when the add found it empty is emptied, never one it or that
		// directory's old path leads to now. A directory that was there stays
		// too: only what the add wrote into it goes. The add makes no link at
		// `path`, so it never removes one.
		if let Some(linked) = &self.linked {
			let _ = linked.empty();
		} else {
			if self.existed.is_some()
				&& fs::symlink_metadata(&self.path).is_ok_and(|meta| meta.is_dir())
			{
				let _ = unlock_tree(&self.path);
				let _ = remove_contents(&self.path);
				clear_tree_mark(&self.path);
			} else if !is_symlink(&self.path) {
				let _ = force_remove(&self.path, &self.path);
			}
			if let Some(mode) = &self.existed
				&& !is_symlink(&self.path)
			{
				let _ = fs::create_dir_all(&self.path);
				let _ = restore_mode(&self.path, mode);
			}
		}
		let registration = match self.guard.take() {
			Some(held) => Ok(Some(held)),
			None => lock_registrations(&self.common),
		};
		if registration.is_ok() {
			let _ = fs::remove_dir_all(&self.admin);
		}
		drop(registration);
		#[cfg(test)]
		test_hooks::before_marker_release(&self.admin);
		if let Some(marker) = self.marker.take() {
			release(marker);
		}
	}
}

/// The directory a link at a worktree's destination led to when the add
/// found it empty, as the add's clean-up empties it. On Linux it is held
/// open from before that check, read and emptied through the descriptor
/// alone, so a path someone renamed or replaced meanwhile is never followed.
/// Elsewhere none is kept: a failed add leaves the link, and what it wrote
/// stays in the directory behind it.
struct LinkedDir {
	#[cfg(target_os = "linux")]
	dir:  tree_dir::TreeDir,
	/// Its mode when it was opened, which the clean-up gives back.
	#[cfg(target_os = "linux")]
	mode: fs::Permissions,
}

impl LinkedDir {
	/// The directory the link at `link` leads to now; `None` where it leads
	/// to no directory, or off Linux.
	#[cfg(target_os = "linux")]
	fn open(link: &Path) -> Option<Self> {
		let real = fs::canonicalize(link).ok()?;
		let dir = tree_dir::TreeDir::open(&real).ok()??;
		let mode = dir.permissions().ok()?;
		Some(Self { dir, mode })
	}

	#[cfg(not(target_os = "linux"))]
	const fn open(_link: &Path) -> Option<Self> {
		None
	}

	/// Whether the directory holds no entries.
	#[cfg(target_os = "linux")]
	fn is_empty(&self) -> Result<bool> {
		Ok(self.dir.is_empty()?)
	}

	#[cfg(not(target_os = "linux"))]
	#[allow(
		clippy::unused_self,
		clippy::unnecessary_wraps,
		reason = "no LinkedDir is made off Linux"
	)]
	const fn is_empty(&self) -> Result<bool> {
		Ok(true)
	}

	/// Removes everything in the directory and gives it its mode back.
	#[cfg(target_os = "linux")]
	fn empty(&self) -> Result<()> {
		self.dir.make_owner_writable()?;
		self.dir.empty()?;
		self.dir.set_mode(self.mode.clone())?;
		Ok(())
	}

	#[cfg(not(target_os = "linux"))]
	#[allow(
		clippy::unused_self,
		clippy::unnecessary_wraps,
		reason = "no LinkedDir is made off Linux"
	)]
	const fn empty(&self) -> Result<()> {
		Ok(())
	}
}

/// Whether `path` is a symbolic link, whatever it leads to.
fn is_symlink(path: &Path) -> bool {
	fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// What an add records of the tree directory it made: its device and inode,
/// and a random token it set on the directory as an extended attribute. A
/// directory someone made again in its place (`mkdir`) can get the same
/// device and inode, but never the token. A copy that keeps extended
/// attributes (`cp -a`, `tar --xattrs`) carries the token, but gets another
/// inode unless the filesystem reuses the old one at once.
#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(windows, allow(dead_code, reason = "Windows never marks a tree or reads a mark back"))]
struct TreeMark {
	dev:   u64,
	ino:   u64,
	token: String,
}

#[cfg(unix)]
impl TreeMark {
	/// Parses a mark as a marker records it after `tree `:
	/// `<dev> <ino> <token>`.
	fn parse(text: &str) -> Option<Self> {
		let mut parts = text.split(' ');
		let mark = Self {
			dev:   parts.next()?.parse().ok()?,
			ino:   parts.next()?.parse().ok()?,
			token: parts.next().filter(|token| !token.is_empty())?.to_owned(),
		};
		parts.next().is_none().then_some(mark)
	}

	/// Whether `meta` and `token` are the directory this mark was set on.
	#[cfg(target_os = "linux")]
	fn is(&self, meta: &fs::Metadata, token: Option<&str>) -> bool {
		use std::os::unix::fs::MetadataExt;
		meta.is_dir()
			&& meta.dev() == self.dev
			&& meta.ino() == self.ino
			&& token == Some(self.token.as_str())
	}
}

/// Sets a fresh token on the directory `dir` and returns its mark; `None`
/// where the filesystem keeps no user extended attributes, or off Linux, so
/// that a later add never takes a directory there for this add's.
#[cfg(target_os = "linux")]
fn mark_tree(dir: &Path) -> Option<TreeMark> {
	use std::os::unix::fs::MetadataExt;
	let token = tree_mark::set(dir).ok()?;
	let meta = fs::symlink_metadata(dir).ok()?;
	Some(TreeMark { dev: meta.dev(), ino: meta.ino(), token })
}

#[cfg(not(target_os = "linux"))]
const fn mark_tree(_dir: &Path) -> Option<TreeMark> {
	None
}

/// The tree directory a reclaim checks and empties, held open from the
/// check to the removal, so a path swapped for a symlink or another directory
/// in between is never followed: the checks and the removal all go through
/// this descriptor, never through the path again.
#[cfg(target_os = "linux")]
mod tree_dir;

/// Removes the token from `dir`, where there is one. A token left behind
/// matches no marker, so a failure only leaves an unused attribute.
#[cfg(target_os = "linux")]
fn clear_tree_mark(dir: &Path) {
	tree_mark::clear(dir);
}

#[cfg(not(target_os = "linux"))]
const fn clear_tree_mark(_dir: &Path) {}

/// The token an add sets on its tree directory, in the user extended
/// attribute [`tree_mark::NAME`]. The directory is never followed through a
/// symlink.
#[cfg(target_os = "linux")]
mod tree_mark {
	use std::{
		ffi::{CStr, CString},
		fmt::Write,
		io,
		os::unix::ffi::OsStrExt,
		path::Path,
	};

	/// The attribute's name.
	pub const NAME: &CStr = c"user.omp.worktree-add";

	fn c_path(path: &Path) -> io::Result<CString> {
		CString::new(path.as_os_str().as_bytes())
			.map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
	}

	/// Sets a fresh random token on `dir` and returns it.
	pub fn set(dir: &Path) -> io::Result<String> {
		let mut bytes = [0_u8; 16];
		// SAFETY: `bytes` is a live, writable buffer of the length passed.
		let got = unsafe { libc::getrandom(bytes.as_mut_ptr().cast(), bytes.len(), 0) };
		if got != bytes.len() as isize {
			return Err(io::Error::last_os_error());
		}
		let mut token = String::with_capacity(2 * bytes.len());
		for byte in bytes {
			let _ = write!(token, "{byte:02x}");
		}
		let path = c_path(dir)?;
		// SAFETY: both names are live NUL-terminated strings, and the value
		// pointer and length describe `token`'s bytes.
		let rc = unsafe {
			libc::lsetxattr(path.as_ptr(), NAME.as_ptr(), token.as_ptr().cast(), token.len(), 0)
		};
		if rc != 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(token)
	}

	/// The token on `dir`, `None` when it has none.
	#[cfg(test)]
	pub fn get(dir: &Path) -> io::Result<Option<String>> {
		let path = c_path(dir)?;
		let mut buf = [0_u8; 64];
		// SAFETY: both names are live NUL-terminated strings, and `buf` is a
		// live, writable buffer of the length passed.
		let len = unsafe {
			libc::lgetxattr(path.as_ptr(), NAME.as_ptr(), buf.as_mut_ptr().cast(), buf.len())
		};
		if len < 0 {
			let err = io::Error::last_os_error();
			return if err.raw_os_error() == Some(libc::ENODATA) {
				Ok(None)
			} else {
				Err(err)
			};
		}
		Ok(std::str::from_utf8(&buf[..len as usize])
			.ok()
			.map(str::to_owned))
	}

	/// The token on the open directory `fd`, `None` when it has none.
	pub fn get_fd(fd: std::os::fd::RawFd) -> io::Result<Option<String>> {
		let mut buf = [0_u8; 64];
		// SAFETY: the name is a live NUL-terminated string, and `buf` is a
		// live, writable buffer of the length passed.
		let len = unsafe { libc::fgetxattr(fd, NAME.as_ptr(), buf.as_mut_ptr().cast(), buf.len()) };
		if len < 0 {
			let err = io::Error::last_os_error();
			return if err.raw_os_error() == Some(libc::ENODATA) {
				Ok(None)
			} else {
				Err(err)
			};
		}
		Ok(std::str::from_utf8(&buf[..len as usize])
			.ok()
			.map(str::to_owned))
	}

	/// Removes the token from `dir`; a failure is ignored.
	pub fn clear(dir: &Path) {
		if let Ok(path) = c_path(dir) {
			// SAFETY: both names are live NUL-terminated strings.
			unsafe { libc::lremovexattr(path.as_ptr(), NAME.as_ptr()) };
		}
	}
}

/// Creates `admin`'s [`ADD_IN_PROGRESS`] marker holding `record`, locked by
/// this process before it takes its name, so no other add sees it unlocked
/// while this one lives. Where the filesystem cannot lock (`ENOLCK` on an NFS
/// mount without a lock daemon, for example) there is no marker: the add goes
/// on as git's does, and its registration is never taken for an abandoned one.
fn lock_marker(admin: &Path, record: &str) -> Result<Option<fs::File>> {
	let staged = admin.join(format!("{ADD_IN_PROGRESS}.{}", std::process::id()));
	let marker = fs::File::create(&staged)?;
	if marker.try_lock().is_err() {
		drop(marker);
		fs::remove_file(&staged)?;
		return Ok(None);
	}
	io::Write::write_all(&mut &marker, record.as_bytes())?;
	fs::rename(&staged, admin.join(ADD_IN_PROGRESS))?;
	Ok(Some(marker))
}

/// Unlocks and closes `marker`. The lock belongs to the open file, which a
/// child forked but not yet exec'd shares for a moment; unlocking frees it
/// for every holder at once.
fn release(marker: fs::File) {
	let _ = marker.unlock();
	drop(marker);
}

/// Holds the registration lock of the repository whose common dir is
/// `common` (`omp_iso::worktree_registration`) for a step of an omp-vcs add.
/// `None` where the filesystem has no locks at all (`flock` answers
/// `ENOLCK`, as on an NFS mount without a lock daemon): an add there runs as
/// git's does, without the lock, as it ran before the lock. Limit: `ENOLCK`
/// has two meanings. Where the filesystem has no lock daemon (NFS) no step
/// holds the lock (the rcopy backend refuses to start there). But the kernel
/// also answers `ENOLCK` when it is out of lock records (flock(2)); then a
/// holder can run, and its `git worktree add` can read this registration
/// while it is written, or, for `Drop`, deleted. Any other failure to take
/// the lock is an error.
fn lock_registrations(
	common: &Path,
) -> io::Result<Option<omp_iso::worktree_registration::RegistrationGuard>> {
	match omp_iso::worktree_registration::lock_worktree_registrations(common) {
		Ok(guard) => Ok(Some(guard)),
		Err(_) if filesystem_has_no_locks(common) => Ok(None),
		Err(err) => Err(err),
	}
}

/// Whether the filesystem of `common` refuses every lock: a lock of the
/// registration lock file that does not wait fails with the error that
/// says so ([`refuses_every_lock`]). A lock file that cannot be opened says
/// nothing of the filesystem.
fn filesystem_has_no_locks(common: &Path) -> bool {
	fs::OpenOptions::new()
		.read(true)
		.write(true)
		.open(common.join(omp_iso::worktree_registration::LOCK_FILE))
		.is_ok_and(|file| match file.try_lock() {
			Err(fs::TryLockError::Error(err)) => refuses_every_lock(&err),
			_ => false,
		})
}

/// Whether `err`, from a lock that does not wait, says that the filesystem
/// has no locks at all: `ENOLCK` on Unix (an NFS mount without a lock
/// daemon), `ERROR_NOT_SUPPORTED` elsewhere. Any other error (`EIO`, a
/// permission) says nothing of a holder, and the step fails.
fn refuses_every_lock(err: &io::Error) -> bool {
	#[cfg(unix)]
	{
		err.raw_os_error() == Some(libc::ENOLCK)
	}
	#[cfg(not(unix))]
	{
		err.kind() == io::ErrorKind::Unsupported
	}
}

/// What `locked` holds while an add runs: the caller's reason, as `git
/// worktree add --lock --reason <lock>` writes it, else git's
/// `initializing`.
fn lock_text(lock: Option<&str>) -> String {
	match lock {
		Some(reason) if !reason.is_empty() && !reason.ends_with('\n') => format!("{reason}\n"),
		Some(reason) => reason.to_owned(),
		None => LOCK_WHILE_ADDING.to_owned(),
	}
}

/// Prefix of a registration an add writes beside `worktrees/` and then
/// moves in whole ([`publish_registration`]).
const STAGED_REGISTRATION: &str = "omp-adding-worktree-";

/// The files an add writes into a staged registration.
const STAGED_FILES: [&str; 4] = ["locked", "gitdir", "commondir", "HEAD"];

/// How old a staged registration must be before an add takes it for one a
/// killed add left where no process can be asked whether it still runs: a
/// live add moves its own into `worktrees/` at once.
#[cfg(not(unix))]
const STALE_STAGED_REGISTRATION: std::time::Duration = std::time::Duration::from_secs(3600);

/// A name for a registration this process stages: [`STAGED_REGISTRATION`],
/// then the pid, the time and a count, all digits, so the sweep can tell it
/// from any other name ([`staging_process`]).
fn staged_registration_name() -> String {
	static STAGED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
	let stamp = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map_or(0, |since| since.as_nanos());
	let count = STAGED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
	format!("{STAGED_REGISTRATION}{}-{stamp}-{count}", std::process::id())
}

/// The process that staged the registration `name` names, when `name` is
/// one [`staged_registration_name`] gives.
fn staging_process(name: &str) -> Option<u32> {
	let digits = |field: &str| !field.is_empty() && field.bytes().all(|byte| byte.is_ascii_digit());
	let mut fields = name.strip_prefix(STAGED_REGISTRATION)?.split('-');
	let pid = fields.next().filter(|&field| digits(field))?;
	let well_formed = fields.next().is_some_and(digits)
		&& fields.next().is_some_and(digits)
		&& fields.next().is_none();
	if well_formed { pid.parse().ok() } else { None }
}

/// Removes the registrations adds staged in `common` and never moved into
/// `worktrees/`: the add was killed between the two. Git never reads them.
/// An entry goes only when its name is one [`staged_registration_name`]
/// gives, it is a directory holding nothing but files an add stages
/// ([`STAGED_FILES`] and its [`ADD_IN_PROGRESS`] marker), and the process
/// that staged it has ended (on Unix, `kill` with signal 0 finds no such
/// process; elsewhere the entry is over an hour old). Anything else stays;
/// a failure is left for the next add.
fn sweep_staged_registrations(common: &Path) {
	let Ok(entries) = fs::read_dir(common) else {
		return;
	};
	for entry in entries.filter_map(std::result::Result::ok) {
		let Some(pid) = staging_process(&entry.file_name().to_string_lossy()) else {
			continue;
		};
		let dir = entry.path();
		let Ok(meta) = fs::symlink_metadata(&dir) else {
			continue;
		};
		if !meta.is_dir() || !staging_has_ended(pid, &meta) {
			continue;
		}
		let Ok(files) = fs::read_dir(&dir) else {
			continue;
		};
		let staged: Option<Vec<PathBuf>> = files
			.map(|file| {
				let file = file.ok()?;
				let name = file.file_name();
				let name = name.to_str()?;
				let known = STAGED_FILES.contains(&name) || name.starts_with(ADD_IN_PROGRESS);
				(known && file.file_type().is_ok_and(|kind| kind.is_file())).then(|| file.path())
			})
			.collect();
		if let Some(files) = staged {
			for file in files {
				let _ = fs::remove_file(file);
			}
			let _ = fs::remove_dir(&dir);
		}
	}
}

/// Whether the add that staged a registration in process `pid`, whose
/// staging directory has the metadata `meta`, has ended: `kill` with no
/// signal finds no such process. One that exists, or that this process may
/// not signal, runs.
#[cfg(unix)]
fn staging_has_ended(pid: u32, _meta: &fs::Metadata) -> bool {
	let Ok(pid) = libc::pid_t::try_from(pid) else {
		return false;
	};
	if pid <= 0 {
		return false;
	}
	// SAFETY: signal 0 sends nothing; it only checks that the process exists.
	let status = unsafe { libc::kill(pid, 0) };
	status == -1 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

/// Elsewhere no process is asked: a staging over an hour old is a dead
/// add's.
#[cfg(not(unix))]
fn staging_has_ended(_pid: u32, meta: &fs::Metadata) -> bool {
	meta
		.modified()
		.ok()
		.and_then(|at| at.elapsed().ok())
		.is_some_and(|age| age > STALE_STAGED_REGISTRATION)
}

/// Moves the registration written whole at `staged` into `worktrees/` of
/// `common`, under a free name for the tree `path`, and returns where it
/// went. The rename replaces nothing
/// (`omp_iso::worktree_registration::rename_no_replace`): a name another
/// registrar took since it was chosen fails it with `AlreadyExists`, and the
/// next name is tried. A stock `git worktree prune` that leaves
/// `worktrees/` empty removes the directory (git's
/// `delete_worktrees_dir_if_empty`), so it is made again. Fails with
/// `Unsupported`, having moved nothing, where no rename replaces nothing.
fn publish_registration(common: &Path, path: &Path, staged: &Path) -> io::Result<PathBuf> {
	let root = common.join("worktrees");
	let mut remade = 0;
	loop {
		make_worktrees_dir(&root)?;
		let admin = root.join(worktree_admin_name(common, path));
		match omp_iso::worktree_registration::rename_no_replace(staged, &admin) {
			Ok(()) => return Ok(admin),
			Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {},
			Err(err) if err.kind() == io::ErrorKind::NotFound && staged.is_dir() && remade < 8 => {
				remade += 1;
			},
			Err(err) => return Err(err),
		}
	}
}

/// Makes `worktrees/` in a common dir, which exists. One already there
/// counts as made, even when a stock `git worktree prune` removes it at once
/// (git's `delete_worktrees_dir_if_empty`): the rename or `mkdir` into it
/// then fails with `NotFound`, and the caller makes it again.
/// `fs::create_dir_all` fails instead: after its `mkdir` answers `EEXIST` it
/// checks that the path is a directory, and returns that `EEXIST` when a
/// prune removed it in between (2 of 3000 adds on the Ubuntu runner).
fn make_worktrees_dir(root: &Path) -> io::Result<()> {
	match fs::create_dir(root) {
		Ok(()) => Ok(()),
		Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
			#[cfg(test)]
			test_hooks::worktrees_dir_seen(root);
			Ok(())
		},
		Err(err) => Err(err),
	}
}

/// Makes a registration directory for the tree `path` in `worktrees/` of
/// `common` with `mkdir`, which takes no name another registrar holds, and
/// returns it: the fallback of [`PendingWorktree::begin`] where no rename
/// replaces nothing (a filesystem that refuses the flag, as NFS and CIFS
/// do, or a system with no such rename). The limit, there only: a stock
/// `git worktree prune` between this `mkdir` and the `locked` written next
/// removes the registration, as it can during git's own add, and the add
/// then fails with `NotFound`.
fn make_registration_in_place(common: &Path, path: &Path) -> io::Result<PathBuf> {
	let root = common.join("worktrees");
	let mut remade = 0;
	loop {
		make_worktrees_dir(&root)?;
		let admin = root.join(worktree_admin_name(common, path));
		match fs::create_dir(&admin) {
			Ok(()) => return Ok(admin),
			Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {},
			Err(err) if err.kind() == io::ErrorKind::NotFound && remade < 8 => remade += 1,
			Err(err) => return Err(err),
		}
	}
}

/// The tree a `worktrees/<id>` administration entry names: its `gitdir`
/// file's directory, a relative `gitdir` resolved against the entry, as git
/// resolves it.
fn registered_tree(admin: &Path) -> Option<PathBuf> {
	let back = fs::read_to_string(admin.join("gitdir")).ok()?;
	let back = Path::new(back.trim());
	if back.as_os_str().is_empty() {
		return None;
	}
	let git_entry = if back.is_absolute() {
		back.to_path_buf()
	} else {
		normalize_path(&admin.join(back))
	};
	git_entry
		.parent()
		.filter(|tree| tree.file_name().is_some())
		.map(Path::to_path_buf)
}

/// `path` with its symlinks resolved as far as it exists: the whole path, or
/// its parent with the last component appended, or the path normalized.
fn resolve_leaf(path: &Path) -> PathBuf {
	if let Ok(real) = fs::canonicalize(path) {
		return real;
	}
	match (path.parent(), path.file_name()) {
		(Some(parent), Some(name)) => {
			fs::canonicalize(parent).map_or_else(|_| normalize_path(path), |parent| parent.join(name))
		},
		_ => normalize_path(path),
	}
}

/// Removes the registration `admin`, which names `tree` and holds an
/// [`ADD_IN_PROGRESS`] marker, and empties `tree`, when the add that made
/// them is dead and both are still what it left. Returns the note to show;
/// `None` when the marker went or changed meanwhile (the add finished, or
/// another add took the registration), so there is nothing of a dead add
/// left here.
fn reclaim_abandoned_add(common: &Path, admin: &Path, tree: &Path) -> Result<Option<String>> {
	// Open for writing too: an NFS client emulates `flock` with a whole-file
	// `fcntl` lock, and an exclusive one needs a writable descriptor.
	let marker = match fs::OpenOptions::new()
		.read(true)
		.write(true)
		.open(admin.join(ADD_IN_PROGRESS))
	{
		Ok(marker) => marker,
		Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
		Err(err) => return Err(err.into()),
	};
	reclaim_with_marker(common, admin, tree, marker)
}

/// [`reclaim_abandoned_add`] with the marker already open, as a reclaim that
/// opened it before the add finished holds it.
fn reclaim_with_marker(
	common: &Path,
	admin: &Path,
	tree: &Path,
	marker: fs::File,
) -> Result<Option<String>> {
	let checked = take_abandoned_add(common, admin, tree, &marker);
	// The marker goes before the moved registration is deleted: on NFS a file
	// still open when it is deleted is renamed to `.nfs…` instead, which
	// keeps its directory. Unlocking also frees the lock for a child forked
	// but not yet exec'd, which shares the open file, so a retry right after a
	// refusal is not taken for a live add.
	release(marker);
	Ok(checked?.map(Reclaimed::finish))
}

/// What a reclaim took from a dead add while its marker was held: the note
/// so far, and the registration moved out of git's view.
struct Reclaimed {
	note:  String,
	moved: PathBuf,
}

impl Reclaimed {
	/// Deletes the moved registration. Returns the note, with what could not
	/// be deleted. The add's token stays on the emptied directory: an add of
	/// the same path that started after the registration moved may have set
	/// its own there already, which no read-then-remove could tell from the
	/// dead add's in one step, and a token no registration records matches
	/// nothing.
	fn finish(self) -> String {
		use std::fmt::Write as _;
		#[cfg(test)]
		test_hooks::after_registration_moved(&self.moved);
		let mut note = self.note;
		if let Err(err) = fs::remove_dir_all(&self.moved)
			&& err.kind() != io::ErrorKind::NotFound
		{
			let _ = write!(
				note,
				"; could not delete the removed registration {}: {err}",
				self.moved.display()
			);
		}
		note
	}
}

/// Checks that the registration `admin` is a dead add's and still what it
/// left, empties its tree and moves the registration out of git's view, all
/// while `marker` is held. `None` when the marker went or changed meanwhile.
fn take_abandoned_add(
	common: &Path,
	admin: &Path,
	tree: &Path,
	marker: &fs::File,
) -> Result<Option<Reclaimed>> {
	let refuse = |why: &str| {
		Error::backend(
			"git worktree add",
			format!(
				"'{}' is registered by an interrupted worktree add ({}) {why}; nothing was removed. \
				 Remove the directory yourself, or run 'git worktree unlock' and 'git worktree remove \
				 --force' on it",
				tree.display(),
				admin.display()
			),
		)
	};
	match marker.try_lock() {
		Ok(()) => {},
		Err(fs::TryLockError::WouldBlock) => {
			return Err(Error::backend(
				"git worktree add",
				format!(
					"'{}' is being added by another worktree add that is still running ({}); wait for \
					 it to finish",
					tree.display(),
					admin.display()
				),
			));
		},
		Err(fs::TryLockError::Error(err)) => {
			return Err(refuse(&format!("whose marker cannot be locked here ({err})")));
		},
	}
	#[cfg(unix)]
	{
		use std::os::unix::fs::MetadataExt;
		// The marker locked must still be the registration's: one opened
		// before its add finished, or before another add took the
		// registration, is a file nobody keeps any more.
		let held = marker.metadata()?;
		match fs::symlink_metadata(admin.join(ADD_IN_PROGRESS)) {
			Ok(named) if named.dev() == held.dev() && named.ino() == held.ino() => {},
			_ => return Ok(None),
		}
		let mut record = String::new();
		io::Read::read_to_string(&mut &*marker, &mut record)?;
		let refuse_record = || {
			refuse("whose marker records nothing to check, or whose lock was changed or removed since")
		};
		let Some((first, rest)) = record.split_once('\n') else {
			return Err(refuse_record());
		};
		let Some((head, locked)) = rest
			.split_once('\n')
			.and_then(|(line, locked)| Some((line.strip_prefix("head ")?, locked)))
		else {
			return Err(refuse_record());
		};
		let made = match first.strip_prefix("tree ") {
			Some("-") => None,
			Some(text) => Some(TreeMark::parse(text).ok_or_else(refuse_record)?),
			None => return Err(refuse_record()),
		};
		if fs::read(admin.join("locked")).ok().as_deref() != Some(locked.as_bytes()) {
			return Err(refuse_record());
		}
		// A commit or a checkout in the tree after the add died is recorded
		// only here: `HEAD` moves (a detached commit is reachable from nothing
		// else) and `logs/HEAD` appears. Removing the registration would lose
		// both. A `HEAD` missing or empty is one the add died before writing:
		// nothing can commit through the registration before `link` writes
		// the tree's gitfile, after it.
		match fs::read_to_string(admin.join("HEAD")) {
			Ok(text) if text.is_empty() || text == format!("{head}\n") => {},
			Err(err) if err.kind() == io::ErrorKind::NotFound => {},
			_ => {
				return Err(refuse(
					"whose HEAD moved since that add wrote it (a commit or a checkout there), which \
					 removing it would lose",
				));
			},
		}
		match fs::symlink_metadata(admin.join("logs").join("HEAD")) {
			Err(err) if err.kind() == io::ErrorKind::NotFound => {},
			_ => {
				return Err(refuse(
					"whose HEAD has a reflog (a commit or a checkout there), which removing it would \
					 lose",
				));
			},
		}
		// Refs of the worktree's own (`refs/worktree/*`, `refs/bisect/*`) live
		// in the registration too; the add writes none.
		match fs::symlink_metadata(admin.join("refs")) {
			Err(err) if err.kind() == io::ErrorKind::NotFound => {},
			_ => {
				return Err(refuse(
					"whose registration holds refs of the worktree's own (refs/worktree, refs/bisect), \
					 which removing it would lose",
				));
			},
		}
		let note = reclaim_tree(common, admin, tree, made.as_ref(), head, &refuse)?;
		// Moved while the marker is held, so no other add can take it first,
		// and under the repository's registration lock, so no omp `git
		// worktree add` reads it as it goes.
		let registration = omp_iso::worktree_registration::lock_worktree_registrations(common)
			.map_err(|err| {
				Error::backend(
					"git worktree add",
					format!(
						"the registration {} of an interrupted worktree add of '{}' stays: {err}; what \
						 that add left in '{}' is gone",
						admin.display(),
						tree.display(),
						tree.display()
					),
				)
			})?;
		let moved = move_registration(common, admin)?;
		drop(registration);
		Ok(Some(Reclaimed { note, moved }))
	}
	#[cfg(not(unix))]
	{
		let _ = common;
		Err(refuse("that this platform cannot check"))
	}
}

/// Empties the tree an interrupted add left at `tree` while it is still the
/// directory that add made (`made`) and holds no repository and no mount
/// point, and returns the note to show; a tree that is gone leaves only the
/// registration to remove. A directory holding `HEAD`, `objects` and `refs`
/// counts as a repository unless the commit the add checked out (`head`, what
/// it wrote to `HEAD`) tracks that `HEAD`. Anything else is refused with
/// `refuse`, and nothing is removed. The tree is opened once, without
/// following a symlink, and every check and the removal go through that
/// descriptor.
#[cfg(target_os = "linux")]
fn reclaim_tree(
	common: &Path,
	admin: &Path,
	tree: &Path,
	made: Option<&TreeMark>,
	head: &str,
	refuse: &impl Fn(&str) -> Error,
) -> Result<String> {
	let not_made_here =
		|| refuse("and the directory there cannot be told apart from one made again in its place");
	let dir = match tree_dir::TreeDir::open(tree) {
		Ok(Some(dir)) => dir,
		Ok(None) => {
			return Ok(format!(
				"removed the registration an interrupted worktree add of {} left",
				tree.display()
			));
		},
		Err(err) if matches!(err.raw_os_error(), Some(libc::ENOTDIR | libc::ELOOP)) => {
			return Err(not_made_here());
		},
		Err(err) => return Err(err.into()),
	};
	if !made.is_some_and(|made| dir.is(made).unwrap_or(false)) {
		return Err(not_made_here());
	}
	if common.starts_with(resolve_leaf(tree)) {
		return Err(refuse("and holds this repository"));
	}
	if !dir.git_entry_is_ours(tree, admin) {
		return Err(refuse("and holds a `.git` that is not this registration's"));
	}
	// The add's own tree never holds a `.git` below its root: the clone leaves
	// out directories a `.git` marks, and a checkout writes a submodule as an
	// empty directory. A bare repository (`HEAD`, `objects`, `refs`) is refused
	// unless the add's commit tracks it, a test fixture: the clone copies an
	// ignored one too, and that copy is refused. A filesystem mounted below the
	// root is someone else's. A stop of the walk comes before anything is
	// removed.
	let tracked = |path: &Path| tracked_by(common, head, path);
	let found = match dir.foreign_entry(&tracked) {
		Ok(found) => found,
		Err(err) => {
			return Err(match tree_dir::stop_of(&err) {
				Some(stop) => refuse(&format!("and {}", stop.reason(tree))),
				None => err.into(),
			});
		},
	};
	match found {
		Some(tree_dir::Foreign::Repository(nested)) => {
			return Err(refuse(&format!("and holds a repository ({})", tree.join(nested).display())));
		},
		Some(tree_dir::Foreign::MountPoint(mount)) => {
			return Err(refuse(&format!(
				"and holds a filesystem mounted below its root ({})",
				tree.join(mount).display()
			)));
		},
		None => {},
	}
	#[cfg(test)]
	test_hooks::before_tree_removal(tree);
	// The directory stays, writable by its owner: it can be a mount point, and
	// the add keeps an empty directory anyway.
	dir.make_owner_writable()?;
	if let Err(err) = dir.empty() {
		let stopped = match tree_dir::stop_of(&err) {
			Some(stop) => {
				format!("stopped: it {}. {}", stop.reason(tree), stop.reached().sentence())
			},
			None => format!("failed: {err}. What the emptying reached before it failed is gone"),
		};
		return Err(Error::backend(
			"git worktree add",
			format!(
				"emptying '{}', the partial tree of an interrupted worktree add ({}), {stopped}, and \
				 the registration stays",
				tree.display(),
				admin.display()
			),
		));
	}
	Ok(format!(
		"emptied the partial tree an interrupted worktree add left at {}, with any file written or \
		 change staged there after that add stopped",
		tree.display()
	))
}

/// Whether the commit an add checked out tracks `path` (relative to the
/// tree's root). `head` is what the add wrote to `HEAD`: an object id, or
/// `ref: <name>`, read where it points now. Anything that cannot be read
/// counts as not tracked.
#[cfg(target_os = "linux")]
fn tracked_by(common: &Path, head: &str, path: &Path) -> bool {
	let Ok(repo) = gix::open(common) else {
		return false;
	};
	let id = match head.strip_prefix("ref: ") {
		Some(name) => {
			let Ok(mut reference) = repo.find_reference(name) else {
				return false;
			};
			match reference.peel_to_id() {
				Ok(id) => id.detach(),
				Err(_) => return false,
			}
		},
		None => match gix::ObjectId::from_hex(head.as_bytes()) {
			Ok(id) => id,
			Err(_) => return false,
		},
	};
	repo
		.find_commit(id)
		.ok()
		.and_then(|commit| commit.tree().ok())
		.is_some_and(|tree| tree.lookup_entry_by_path(path).ok().flatten().is_some())
}

/// Off Linux an add marks no tree (`made` is always `None`), so only a tree
/// that is gone is reclaimed: its registration is removed.
#[cfg(all(unix, not(target_os = "linux")))]
fn reclaim_tree(
	_common: &Path,
	_admin: &Path,
	tree: &Path,
	_made: Option<&TreeMark>,
	_head: &str,
	refuse: &impl Fn(&str) -> Error,
) -> Result<String> {
	match fs::symlink_metadata(tree) {
		Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(format!(
			"removed the registration an interrupted worktree add of {} left",
			tree.display()
		)),
		Err(err) => Err(err.into()),
		Ok(_) => Err(refuse(
			"and the directory there cannot be told apart from one made again in its place",
		)),
	}
}

/// Prefix of a registration a reclaim moved out of `worktrees/` before
/// deleting it.
const MOVED_REGISTRATION: &str = "omp-removed-worktree-";

/// Takes the registration `admin` out of git's view at once, by moving it out
/// of `worktrees/` into the common directory, and returns where it went. A
/// move that fails leaves the registration whole, so a later add finds and
/// retries it.
#[cfg(unix)]
fn move_registration(common: &Path, admin: &Path) -> io::Result<PathBuf> {
	let name = admin
		.file_name()
		.map_or_else(String::new, |name| name.to_string_lossy().into_owned());
	let stamp = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map_or(0, |since| since.as_nanos());
	let moved = common.join(format!("{MOVED_REGISTRATION}{name}-{}-{stamp}", std::process::id()));
	fs::rename(admin, &moved)?;
	Ok(moved)
}

/// Deletes the registrations earlier reclaims moved out of `worktrees/` and
/// did not get to delete (a kill between the move and the delete, or a file
/// that could not go). Git never reads them; a failure is left for the next
/// add.
fn sweep_moved_registrations(common: &Path) {
	let Ok(entries) = fs::read_dir(common) else {
		return;
	};
	for entry in entries.filter_map(std::result::Result::ok) {
		if entry
			.file_name()
			.to_string_lossy()
			.starts_with(MOVED_REGISTRATION)
			&& entry.file_type().is_ok_and(|kind| kind.is_dir())
		{
			let _ = fs::remove_dir_all(entry.path());
		}
	}
}

/// Gives `dir` the permissions `mode` when it has others. Only the owner (or
/// root) may change a mode, even to the same value, so a directory someone
/// else owns that still has its mode is left alone.
fn restore_mode(dir: &Path, mode: &fs::Permissions) -> io::Result<()> {
	if fs::symlink_metadata(dir)?.permissions() != *mode {
		fs::set_permissions(dir, mode.clone())?;
	}
	Ok(())
}

/// A seam for tests: code run at fixed points of a worktree add, on the
/// calling thread.
#[cfg(test)]
mod test_hooks {
	use std::{cell::RefCell, path::Path};

	type Hook = Box<dyn FnMut(&Path)>;
	#[cfg(target_os = "linux")]
	type ErrnoHook = Box<dyn FnMut(&Path) -> Option<i32>>;

	thread_local! {
		static AFTER_DESTINATION_CHECKED: RefCell<Option<Hook>> = const { RefCell::new(None) };
		static BEFORE_MARKER_RELEASE: RefCell<Option<Hook>> = const { RefCell::new(None) };
		static BEFORE_TREE_REMOVAL: RefCell<Option<Hook>> = const { RefCell::new(None) };
		static AFTER_REGISTRATION_MOVED: RefCell<Option<Hook>> = const { RefCell::new(None) };
		static BEFORE_ENTRY_OPEN: RefCell<Option<Hook>> = const { RefCell::new(None) };
		static REGISTRATION_DIR_MADE: RefCell<Option<Hook>> = const { RefCell::new(None) };
		static WORKTREES_DIR_SEEN: RefCell<Option<Hook>> = const { RefCell::new(None) };
		#[cfg(target_os = "linux")]
		static UNLINK_ERROR: RefCell<Option<ErrnoHook>> = const { RefCell::new(None) };
		#[cfg(target_os = "linux")]
		static PROBES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
		#[cfg(target_os = "linux")]
		static MOUNT_IDS: std::cell::Cell<MountIds> = const { std::cell::Cell::new(MountIds::Statx) };
	}

	/// Runs `hook` with the new registration's directory as soon as an add
	/// on this thread has made it, before it writes `locked` there, until
	/// [`clear`]: where git's own add, and an add that makes its
	/// registration in place, leave a registration that `git worktree
	/// prune` removes at once.
	pub fn set_registration_dir_made(hook: impl FnMut(&Path) + 'static) {
		REGISTRATION_DIR_MADE.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
	}

	pub fn registration_dir_made(dir: &Path) {
		REGISTRATION_DIR_MADE.with(|slot| {
			if let Some(hook) = slot.borrow_mut().as_mut() {
				hook(dir);
			}
		});
	}

	/// Runs `hook` with `worktrees/` when an add on this thread found it
	/// already there, until [`clear`].
	pub fn set_worktrees_dir_seen(hook: impl FnMut(&Path) + 'static) {
		WORKTREES_DIR_SEEN.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
	}

	pub fn worktrees_dir_seen(dir: &Path) {
		WORKTREES_DIR_SEEN.with(|slot| {
			if let Some(hook) = slot.borrow_mut().as_mut() {
				hook(dir);
			}
		});
	}

	/// Makes an add on this thread find no rename that replaces nothing, as
	/// on NFS or CIFS, until [`clear`].
	pub fn set_exclusive_rename_unsupported() {
		omp_iso::worktree_registration::test_hooks::set_exclusive_rename_unsupported(true);
	}

	/// Where the reclaim's walks on this thread take mount ids from.
	#[cfg(target_os = "linux")]
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub enum MountIds {
		/// `statx`, else `/proc/self/fdinfo`: what the system gives.
		Statx,
		/// `/proc/self/fdinfo` alone, as on a kernel before 5.8.
		FdinfoOnly,
		/// Neither: a system that reports no mount ids.
		None,
	}

	/// Makes the reclaim's walks on this thread take mount ids from `ids`,
	/// until [`clear`].
	#[cfg(target_os = "linux")]
	pub fn set_mount_ids(ids: MountIds) {
		MOUNT_IDS.with(|slot| slot.set(ids));
	}

	#[cfg(target_os = "linux")]
	pub fn mount_ids() -> MountIds {
		MOUNT_IDS.with(std::cell::Cell::get)
	}

	/// Counts an `O_PATH` probe of an entry's mount on this thread.
	#[cfg(target_os = "linux")]
	pub fn count_probe() {
		PROBES.with(|count| count.set(count.get() + 1));
	}

	/// The `O_PATH` probes of entries' mounts on this thread since [`clear`].
	#[cfg(target_os = "linux")]
	pub fn probes() -> usize {
		PROBES.with(std::cell::Cell::get)
	}

	/// Makes the emptying on this thread fail its `unlinkat` of an entry with
	/// the error number `hook` gives for the entry's name, until [`clear`]:
	/// how an NFS client refuses its `.nfs…` name for a deleted file still
	/// open (`EBUSY`), which no test can make otherwise.
	#[cfg(target_os = "linux")]
	pub fn set_unlink_error(hook: impl FnMut(&Path) -> Option<i32> + 'static) {
		UNLINK_ERROR.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
	}

	#[cfg(target_os = "linux")]
	pub fn unlink_error(name: &std::ffi::OsStr) -> Option<i32> {
		UNLINK_ERROR.with(|slot| {
			slot
				.borrow_mut()
				.as_mut()
				.and_then(|hook| hook(Path::new(name)))
		})
	}

	/// Runs `hook` with an entry's name just before a reclaim's walk or
	/// emptying on this thread opens that entry as a directory, until
	/// [`clear`].
	#[cfg(target_os = "linux")]
	pub fn set_before_entry_open(hook: impl FnMut(&Path) + 'static) {
		BEFORE_ENTRY_OPEN.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
	}

	#[cfg(target_os = "linux")]
	pub fn before_entry_open(name: &std::ffi::OsStr) {
		BEFORE_ENTRY_OPEN.with(|slot| {
			if let Some(hook) = slot.borrow_mut().as_mut() {
				hook(Path::new(name));
			}
		});
	}

	/// Runs `hook` with the moved registration's path after a reclaim on
	/// this thread let go of the marker and before it deletes the moved
	/// registration, until [`clear`].
	#[cfg(target_os = "linux")]
	pub fn set_after_registration_moved(hook: impl FnMut(&Path) + 'static) {
		AFTER_REGISTRATION_MOVED.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
	}

	pub fn after_registration_moved(moved: &Path) {
		AFTER_REGISTRATION_MOVED.with(|slot| {
			if let Some(hook) = slot.borrow_mut().as_mut() {
				hook(moved);
			}
		});
	}

	/// Runs `hook` with the tree's path just before a reclaim on this thread
	/// empties it, until [`clear`].
	#[cfg(target_os = "linux")]
	pub fn set_before_tree_removal(hook: impl FnMut(&Path) + 'static) {
		BEFORE_TREE_REMOVAL.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
	}

	#[cfg(target_os = "linux")]
	pub fn before_tree_removal(tree: &Path) {
		BEFORE_TREE_REMOVAL.with(|slot| {
			if let Some(hook) = slot.borrow_mut().as_mut() {
				hook(tree);
			}
		});
	}

	/// Runs `hook` with the registration's administrative directory just
	/// before a failed add on this thread releases its marker, until
	/// [`clear`].
	pub fn set_before_marker_release(hook: impl FnMut(&Path) + 'static) {
		BEFORE_MARKER_RELEASE.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
	}

	pub fn clear() {
		AFTER_DESTINATION_CHECKED.with(|slot| *slot.borrow_mut() = None);
		BEFORE_MARKER_RELEASE.with(|slot| *slot.borrow_mut() = None);
		BEFORE_TREE_REMOVAL.with(|slot| *slot.borrow_mut() = None);
		AFTER_REGISTRATION_MOVED.with(|slot| *slot.borrow_mut() = None);
		BEFORE_ENTRY_OPEN.with(|slot| *slot.borrow_mut() = None);
		REGISTRATION_DIR_MADE.with(|slot| *slot.borrow_mut() = None);
		WORKTREES_DIR_SEEN.with(|slot| *slot.borrow_mut() = None);
		omp_iso::worktree_registration::test_hooks::set_exclusive_rename_unsupported(false);
		#[cfg(target_os = "linux")]
		UNLINK_ERROR.with(|slot| *slot.borrow_mut() = None);
		#[cfg(target_os = "linux")]
		PROBES.with(|count| count.set(0));
		#[cfg(target_os = "linux")]
		MOUNT_IDS.with(|slot| slot.set(MountIds::Statx));
	}

	pub fn before_marker_release(admin: &Path) {
		BEFORE_MARKER_RELEASE.with(|slot| {
			if let Some(hook) = slot.borrow_mut().as_mut() {
				hook(admin);
			}
		});
	}

	/// Runs `hook` with the destination's path after an add on this thread
	/// found it empty and before it registers the worktree, until [`clear`].
	#[cfg(target_os = "linux")]
	pub fn set_after_destination_checked(hook: impl FnMut(&Path) + 'static) {
		AFTER_DESTINATION_CHECKED.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
	}

	pub fn after_destination_checked(path: &Path) {
		AFTER_DESTINATION_CHECKED.with(|slot| {
			if let Some(hook) = slot.borrow_mut().as_mut() {
				hook(path);
			}
		});
	}
}

/// Removes everything in the directory `dir`, keeping the directory.
fn remove_contents(dir: &Path) -> Result<()> {
	for entry in fs::read_dir(dir)? {
		force_remove(dir, &entry?.path())?;
	}
	Ok(())
}

/// Remove a file, symlink, or directory tree at `path`; missing is fine.
fn remove_existing(path: &Path) -> Result<()> {
	match fs::symlink_metadata(path) {
		Ok(meta) if meta.is_dir() => fs::remove_dir_all(path)?,
		Ok(_) => fs::remove_file(path)?,
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => {},
		Err(err) => return Err(err.into()),
	}
	Ok(())
}

/// Recreate the symlink at `src` as `dst` (a plain file holding the link
/// target on platforms without symlinks, matching git's `core.symlinks=false`).
fn copy_symlink(src: &Path, dst: &Path) -> Result<()> {
	let target = fs::read_link(src)?;
	#[cfg(unix)]
	std::os::unix::fs::symlink(&target, dst)?;
	#[cfg(not(unix))]
	fs::write(dst, target.to_string_lossy().as_bytes())?;
	Ok(())
}

/// Remove now-empty ancestors of a deleted entry, walking up from `parent`
/// and stopping at `root`, the first non-empty directory, or — when `scope`
/// is non-empty — the first directory outside every scoped pathspec.
fn prune_empty_parents(
	root: &Path,
	mut parent: Option<&Path>,
	scope: &BTreeSet<String>,
) -> Result<()> {
	while let Some(dir) = parent {
		if dir == root {
			break;
		}
		if !scope.is_empty() {
			let Ok(rel) = dir.strip_prefix(root) else {
				break;
			};
			let rel = rel.to_string_lossy().replace('\\', "/");
			let in_scope = scope.iter().any(|p| {
				*p == rel
					|| rel
						.strip_prefix(p.as_str())
						.is_some_and(|r| r.starts_with('/'))
			});
			if !in_scope {
				break;
			}
		}
		match fs::remove_dir(dir) {
			Ok(()) => parent = dir.parent(),
			Err(err)
				if matches!(
					err.kind(),
					std::io::ErrorKind::NotFound | std::io::ErrorKind::DirectoryNotEmpty
				) =>
			{
				break;
			},
			Err(err) => return Err(err.into()),
		}
	}
	Ok(())
}

/// A name in `worktrees/` of `common` that no entry holds, for the tree
/// `path`: its file name, with a number after it if that is taken. A
/// dangling symlink there holds its name too, so that an exclusive `mkdir`
/// or rename to it, which fails, is not tried again forever.
fn worktree_admin_name(common: &Path, path: &Path) -> String {
	let base = path
		.file_name()
		.and_then(|s| s.to_str())
		.filter(|s| !s.is_empty())
		.unwrap_or("worktree");
	let mut name = base.to_owned();
	let mut n = 1;
	while fs::symlink_metadata(common.join("worktrees").join(&name)).is_ok() {
		name = format!("{base}{n}");
		n += 1;
	}
	name
}

impl GitRepo {
	/// Whether a worktree of the repository has `full_ref` checked out. A bare
	/// repository's own `HEAD` checks nothing out, as git's `is_shared_symref`
	/// skips a bare main worktree.
	fn branch_is_checked_out(&self, full_ref: &str) -> Result<bool> {
		let common = &self.info().common_dir;
		let expected = format!("ref: {full_ref}");
		let points_at =
			|head: &Path| fs::read_to_string(head).is_ok_and(|head| head.trim() == expected);
		if points_at(&common.join("HEAD")) && !self.is_common_repo_bare()? {
			return Ok(true);
		}
		let Ok(entries) = fs::read_dir(common.join("worktrees")) else {
			return Ok(false);
		};
		Ok(entries
			.filter_map(std::result::Result::ok)
			.any(|entry| points_at(&entry.path().join("HEAD"))))
	}
}

/// Whether a tracked file of `repo`'s checkout differs from the index, each
/// read through the repository's filters as git reads it. The caller holds
/// `registration`, the registration lock of the repository, and the filter
/// drivers run under it ([`gix_with_filters_under`]).
fn tracked_worktree_dirty(
	repo: &GitRepo,
	registration: &omp_iso::worktree_registration::RegistrationGuard,
) -> Result<bool> {
	let gix = gix_with_filters_under(repo, registration)?;
	let index = load_index_or_head(&gix, "git worktree remove")?;
	let mut filter = WorktreeFilter::staging(&gix, "git worktree remove")?;
	for entry in index.entries() {
		let path = entry.path(&index).to_str_lossy();
		if worktree_id(&gix, &mut filter, repo.root(), &path, entry.mode)? != Some(entry.id) {
			return Ok(true);
		}
	}
	Ok(false)
}

/// [`GitRepo::gix`] of `repo` whose clean and process filter drivers run
/// with [`HOLDER_ENV`](omp_iso::worktree_registration::HOLDER_ENV) naming
/// `registration`, a registration lock the caller holds. An omp step of the
/// repository that such a driver runs then runs under that lock, as one that
/// a hook of the holder's git command runs does, rather than wait for it for
/// ever. Gix gives a driver no environment of its own, so the shell that
/// runs the driver's command sets the variable: a section of this handle's
/// configuration, after every other, gives each driver its command with an
/// `export` ahead of it.
///
/// An empty command stays as it is: git runs no such filter, and gix cannot
/// run it, where with the `export` ahead of it, it would be a filter that
/// succeeds and prints nothing, and every file under it would read as
/// empty.
///
/// # Errors
/// When the configuration cannot take the section. The removal is refused
/// then, and nothing is deleted.
fn gix_with_filters_under(
	repo: &GitRepo,
	registration: &omp_iso::worktree_registration::RegistrationGuard,
) -> Result<gix::Repository> {
	const OP: &str = "git worktree remove";
	let mut gix = repo.gix()?;
	let Some((name, value)) = registration.holder_env() else {
		return Ok(gix);
	};
	let mut export = BString::from(format!("export {name}="));
	export.extend_from_slice(&shell_quoted(value.as_encoded_bytes()));
	export.extend_from_slice(b"; ");
	let mut overrides = Vec::new();
	for driver in gix::filter::Pipeline::options(&gix)
		.map_err(|err| Error::backend(OP, err))?
		.drivers
	{
		let commands: Vec<_> = [("clean", driver.clean), ("process", driver.process)]
			.into_iter()
			.filter_map(|(key, command)| Some((key, command.filter(|command| !command.is_empty())?)))
			.collect();
		if !commands.is_empty() {
			overrides.push((driver.name, commands));
		}
	}
	if overrides.is_empty() {
		return Ok(gix);
	}
	let mut config = gix.config_snapshot_mut();
	for (driver, commands) in overrides {
		let meta = gix::config::file::Metadata::from(gix::config::Source::Api);
		let mut section = config
			.new_section_with_meta("filter", driver, meta)
			.map_err(|err| Error::backend(OP, err))?;
		for (key, command) in commands {
			let mut value = export.clone();
			value.extend_from_slice(&command);
			section
				.push(key, Some(value.as_bstr()))
				.map_err(|err| Error::backend(OP, err))?;
		}
	}
	config.commit().map_err(|err| Error::backend(OP, err))?;
	Ok(gix)
}

/// `bytes` as one word of a POSIX shell, in single quotes. Gix puts the
/// file's name in place of each `%f` of a driver's command: a `%f` of
/// `bytes` is written `%''f`, which the shell reads as `%f`.
fn shell_quoted(bytes: &[u8]) -> Vec<u8> {
	let mut out = vec![b'\''];
	let mut after_percent = false;
	for &byte in bytes {
		match byte {
			b'\'' => out.extend_from_slice(b"'\\''"),
			b'f' if after_percent => out.extend_from_slice(b"''f"),
			_ => out.push(byte),
		}
		after_percent = byte == b'%';
	}
	out.push(b'\'');
	out
}

fn snapshot_refs(repo: &gix::Repository) -> Result<Vec<(String, gix::hash::ObjectId)>> {
	let platform = repo
		.references()
		.map_err(|e| Error::backend("git detach", e))?;
	let iter = platform
		.all()
		.map_err(|e| Error::backend("git detach", e))?;
	let mut out = Vec::new();
	for reference in iter {
		let mut reference = reference.map_err(|e| Error::backend("git detach", e))?;
		let name = reference.name().as_bstr().to_str_lossy().into_owned();
		if let Ok(id) = reference.peel_to_id() {
			out.push((name, id.detach()));
		}
	}
	Ok(out)
}

fn copy_named_files(dir: &Path, prefix: &str) -> Result<Vec<(String, Vec<u8>)>> {
	let mut out = Vec::new();
	let Ok(entries) = fs::read_dir(dir) else {
		return Ok(out);
	};
	for entry in entries {
		let entry = entry?;
		let name = entry.file_name().to_string_lossy().into_owned();
		if name.starts_with(prefix) {
			out.push((name, fs::read(entry.path())?));
		}
	}
	Ok(out)
}

/// The registration the worktree `.git` file `git_entry` names, when that
/// registration names the directory holding `git_entry` back, both read as
/// git reads them (`omp_iso::worktree_registration`). A `.git` file copied
/// from another worktree, or linked to its `.git`, names that worktree's
/// registration, which is not this one's to delete; a file git refuses names
/// none.
///
/// The directories are compared by file identity. Git writes `gitdir`
/// resolved, or with `worktree.useRelativePaths` relative to the
/// registration, while `git_entry` may be spelled through a symlink, a short
/// (8.3) name or a share of the drive. Comparing the `.git` files instead
/// would match a hard link of one in another directory.
fn registered_admin(git_entry: &Path) -> Result<Option<PathBuf>> {
	use omp_iso::{identity::same_file, worktree_registration as registration};
	// As read, not normalized: git resolves the `..` of a relative path from
	// where the tree is, which a symlink in `git_entry` hides from a lexical
	// normalization.
	let admin = match registration::read_gitfile(git_entry) {
		Ok(admin) => admin,
		Err(err) if err.kind() == io::ErrorKind::InvalidData => return Ok(None),
		Err(err) => return Err(err.into()),
	};
	let names_entry = git_entry.parent().is_some_and(|tree| {
		registration::registered_checkout(&admin)
			.is_ok_and(|checkout| same_file(&checkout, tree).unwrap_or(false))
	});
	Ok(names_entry.then_some(admin))
}

/// [`omp_iso::worktree_registration::take_registration`] of the registration
/// `admin` of the tree `tree` (read by [`registered_admin`]), for the step
/// `step` to delete; its errors name `step`.
fn take_registration(
	admin: &Path,
	tree: &Path,
	common: &Path,
	step: &'static str,
) -> Result<Option<(PathBuf, PathBuf)>> {
	omp_iso::worktree_registration::take_registration(admin, tree, common)
		.map_err(|err| Error::backend(step, err))
}

fn write_loose_ref(git_dir: &Path, name: &str, id: gix::hash::ObjectId) -> Result<()> {
	let path = git_dir.join(name);
	if let Some(parent) = path.parent() {
		fs::create_dir_all(parent)?;
	}
	fs::write(path, format!("{}\n", id.to_hex()))?;
	Ok(())
}
#[cfg(test)]
mod tests {
	use std::process::Command;

	use tempfile::TempDir;

	use super::*;
	use crate::types::CommitAuthor;
	#[cfg(unix)]
	use crate::types::CommitHookSession;

	thread_local! {
		/// What [`deletion_gap`] runs next on this thread.
		static DELETION_GAP: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
	}

	/// Run by `detach_git_dir` once the tree's `.git` is gone, and by
	/// `worktree_remove` once the checkout is gone, before the registration
	/// is deleted: where stock git, which takes no registration lock, could
	/// prune and add between the two.
	pub(super) fn deletion_gap() {
		if let Some(run) = DELETION_GAP.with(|gap| gap.borrow_mut().take()) {
			run();
		}
	}

	fn git(dir: &Path, args: &[&str]) -> String {
		let output = Command::new("git")
			.arg("-C")
			.arg(dir)
			.args(args)
			.output()
			.unwrap();
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout)
			.unwrap()
			.trim_end()
			.to_owned()
	}

	fn fixture() -> (TempDir, GitRepo) {
		let temp = tempfile::tempdir().unwrap();
		git(temp.path(), &["init", "-q", "-b", "main"]);
		git(temp.path(), &["config", "user.name", "Test"]);
		git(temp.path(), &["config", "user.email", "test@example.com"]);
		// gix reads the developer's `~/.gitconfig`, where a global
		// `core.hooksPath` would redirect hook lookup away from this fixture.
		git(temp.path(), &["config", "core.hooksPath", ".git/hooks"]);
		// Assertions compare exact worktree bytes; Git for Windows' system
		// `core.autocrlf=true` would check them out as CRLF. Tests covering
		// line-ending conversion opt back in explicitly.
		git(temp.path(), &["config", "core.autocrlf", "false"]);
		fs::write(temp.path().join("a"), "one\n").unwrap();
		fs::write(temp.path().join("b"), "two\n").unwrap();
		git(temp.path(), &["add", "."]);
		git(temp.path(), &["commit", "-qm", "base"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		(temp, repo)
	}

	/// An add of `tree` that died after writing into it: a real registration
	/// and marker whose lock nobody holds. Returns the administrative
	/// directory.
	fn abandoned_add(repo: &GitRepo, tree: &Path, lock: Option<&str>) -> PathBuf {
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let mut pending = PendingWorktree::begin(tree, &repo.info().common_dir, &head, lock).unwrap();
		pending.link().unwrap();
		fs::write(tree.join("partial"), "copied\n").unwrap();
		let admin = pending.admin.clone();
		release(pending.marker.take().unwrap());
		pending.finished = true;
		admin
	}

	/// Whether `dir` is an empty directory.
	#[cfg(target_os = "linux")]
	fn is_empty_dir(dir: &Path) -> bool {
		fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_none())
	}

	/// Gives the owner write permission on every directory below its roots
	/// when it drops, so that the temp dirs dropped after it can remove the
	/// read-only directories a test made in them, also when the test fails
	/// midway: `TempDir` leaves what it cannot remove in place, silently.
	#[cfg(unix)]
	struct Writable(Vec<PathBuf>);

	#[cfg(unix)]
	impl Drop for Writable {
		fn drop(&mut self) {
			use std::os::unix::fs::PermissionsExt;
			fn walk(dir: &Path) {
				let Ok(meta) = fs::symlink_metadata(dir) else {
					return;
				};
				if !meta.is_dir() {
					return;
				}
				let mode = meta.permissions().mode() | 0o700;
				let _ = fs::set_permissions(dir, fs::Permissions::from_mode(mode));
				for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
					walk(&entry.path());
				}
			}
			for root in &self.0 {
				walk(root);
			}
		}
	}

	/// The tree a privileged caller made around a mount for one of the two
	/// mount tests below, at a path other runs of the test may be given too.
	/// A run opens the tree once and holds an exclusive lock (`flock`) on that
	/// open directory while it lasts, so runs that take the lock take turns.
	/// It needs the tree to hold nothing but the mount, and the paths it
	/// makes not to exist yet; where it refuses, it removes nothing. Once it
	/// took the tree, [`Self::clear`] removes those paths through the
	/// directories the run opened ([`Self::at`]), and the mark the add sets on
	/// the tree through the tree's descriptor; the drop does too, so the next
	/// run finds the tree as this one did, also when the test fails midway.
	/// It relies on the caller: no other process writes those paths while the
	/// run holds the tree, as the removal goes by name.
	#[cfg(target_os = "linux")]
	struct ProvidedTree {
		/// The directories the paths in `made` are in, each opened once, the
		/// tree first: its lock is the run's.
		dirs:  Vec<(PathBuf, fs::File)>,
		made:  Vec<PathBuf>,
		/// Set once the run took the tree: a refusal removes nothing.
		armed: bool,
	}

	#[cfg(target_os = "linux")]
	impl ProvidedTree {
		/// Takes `tree`, the directory `mount` is in, once no other run holds
		/// it; `made` are the paths this run makes.
		fn take(tree: &Path, mount: &Path, made: Vec<PathBuf>) -> Self {
			let lock = fs::File::open(tree).unwrap();
			lock
				.lock()
				.unwrap_or_else(|err| panic!("locking {}: {err}", tree.display()));
			let mut dirs = vec![(tree.to_owned(), lock)];
			for path in &made {
				let parent = path.parent().unwrap();
				if !dirs.iter().any(|(dir, _)| dir == parent) {
					dirs.push((parent.to_owned(), fs::File::open(parent).unwrap()));
				}
			}
			let mut provided = Self { dirs, made, armed: false };
			let replaced = || format!("{} was made again while this run held it", tree.display());
			assert!(provided.same_paths(), "{}", replaced());
			let mut found: Vec<PathBuf> = fs::read_dir(tree)
				.unwrap()
				.map(|entry| entry.unwrap().path())
				.filter(|path| path != mount)
				.collect();
			for path in &provided.made {
				if !found.contains(path) && fs::symlink_metadata(provided.at(path)).is_ok() {
					found.push(path.clone());
				}
			}
			assert!(provided.same_paths(), "{}", replaced());
			assert!(
				found.is_empty(),
				"{} holds {found:?} beside {}: another run's, or what a run that was killed left; \
				 this run removed nothing",
				tree.display(),
				mount.display()
			);
			provided.armed = true;
			provided
		}

		/// Whether each path in `dirs` still names the directory opened there.
		fn same_paths(&self) -> bool {
			use std::os::unix::fs::MetadataExt;
			self
				.dirs
				.iter()
				.all(|(path, dir)| match (fs::metadata(path), dir.metadata()) {
					(Ok(named), Ok(held)) => (named.dev(), named.ino()) == (held.dev(), held.ino()),
					_ => false,
				})
		}

		/// `path`, one of `made`, reached through the directory this run
		/// opened for its parent: `/proc/self/fd/<fd>/<name>`.
		fn at(&self, path: &Path) -> PathBuf {
			use std::os::fd::AsRawFd;
			let parent = path.parent().unwrap_or(path);
			let fd = self
				.dirs
				.iter()
				.find(|(dir, _)| dir == parent)
				.map_or(-1, |(_, dir)| dir.as_raw_fd());
			Path::new("/proc/self/fd")
				.join(fd.to_string())
				.join(path.file_name().unwrap_or_default())
		}

		/// Removes what this run made, and the mark its add set on the tree.
		fn clear(&self) {
			use std::os::fd::AsRawFd;
			for path in &self.made {
				let at = self.at(path);
				let _ = fs::remove_dir_all(&at).or_else(|_| fs::remove_file(&at));
			}
			// Through the tree's own descriptor, whatever its path names now.
			// SAFETY: the descriptor is the open tree `self` owns, and the name
			// is a live NUL-terminated string.
			unsafe { libc::fremovexattr(self.dirs[0].1.as_raw_fd(), tree_mark::NAME.as_ptr()) };
		}
	}

	#[cfg(target_os = "linux")]
	impl Drop for ProvidedTree {
		fn drop(&mut self) {
			if self.armed {
				self.clear();
			}
		}
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_empties_a_dead_adds_tree_removes_its_registration_and_reports_it() {
		use std::os::unix::fs::MetadataExt;
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		let inode = fs::metadata(&tree).unwrap().ino();
		let token = tree_mark::get(&tree).unwrap();
		let notes = repo.worktree_reclaim_abandoned(&tree).unwrap();
		assert_eq!(notes.len(), 1, "{notes:?}");
		assert!(
			notes[0].contains("emptied the partial tree")
				&& notes[0].contains("any file written or change staged there"),
			"{notes:?}"
		);
		assert!(is_empty_dir(&tree) && !admin.exists());
		assert_eq!(fs::metadata(&tree).unwrap().ino(), inode, "the directory was not kept");
		// A token is never removed after the registration moved: another add
		// of the path may have set its own by then.
		assert_eq!(tree_mark::get(&tree).unwrap(), token, "the reclaim removed the token");
		// With a lock of the caller's, too.
		let admin = abandoned_add(&repo, &tree, Some("in use"));
		assert_eq!(repo.worktree_reclaim_abandoned(&tree).unwrap().len(), 1);
		assert!(is_empty_dir(&tree) && !admin.exists());
	}

	#[test]
	fn reclaim_refuses_a_live_add_and_one_that_recorded_nothing() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let live = trees.path().join("live");
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let pending = PendingWorktree::begin(&live, &repo.info().common_dir, &head, None).unwrap();
		fs::write(live.join("partial"), "copied\n").unwrap();
		let err = repo
			.worktree_reclaim_abandoned(&live)
			.unwrap_err()
			.to_string();
		assert!(err.contains("another worktree add that is still running"), "{err}");
		assert!(!err.contains("Remove the directory"), "{err}");
		assert!(live.join("partial").is_file() && pending.admin.is_dir());
		drop(pending);
		// A marker with no record (written by hand, or emptied) is refused.
		#[cfg(unix)]
		{
			let bare = trees.path().join("bare");
			let admin = abandoned_add(&repo, &bare, None);
			fs::write(admin.join(ADD_IN_PROGRESS), "").unwrap();
			let err = repo
				.worktree_reclaim_abandoned(&bare)
				.unwrap_err()
				.to_string();
			assert!(err.contains("records nothing"), "{err}");
			assert!(bare.join("partial").is_file() && admin.is_dir());
		}
	}

	/// Where the reclaim cannot check a tree, it refuses and keeps it.
	#[cfg(not(target_os = "linux"))]
	#[test]
	fn reclaim_refuses_where_the_platform_cannot_check() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		let err = repo
			.worktree_reclaim_abandoned(&tree)
			.unwrap_err()
			.to_string();
		let reason = if cfg!(windows) {
			"cannot check"
		} else {
			"cannot be told apart"
		};
		assert!(err.contains(reason), "{err}");
		assert!(tree.join("partial").is_file() && admin.is_dir());
	}

	/// A directory made again in the tree's place can get the same device
	/// and inode; without the add's token it is refused and kept.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_refuses_a_directory_without_the_adds_token() {
		use std::os::unix::fs::MetadataExt;
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		// The same inode without the token: what a filesystem that reuses
		// the inode at once gives a directory made again.
		let same = trees.path().join("same-inode");
		let admin = abandoned_add(&repo, &same, None);
		tree_mark::clear(&same);
		fs::write(same.join("my-work.txt"), "mine\n").unwrap();
		let err = repo
			.worktree_reclaim_abandoned(&same)
			.unwrap_err()
			.to_string();
		assert!(err.contains("cannot be told apart"), "{err}");
		assert!(same.join("my-work.txt").is_file() && admin.is_dir());
		// A directory really made again, whatever inode it gets.
		let again = trees.path().join("made-again");
		let admin = abandoned_add(&repo, &again, None);
		let before = fs::metadata(&again).unwrap().ino();
		fs::remove_dir_all(&again).unwrap();
		fs::create_dir(&again).unwrap();
		fs::write(again.join("my-work.txt"), "mine\n").unwrap();
		eprintln!(
			"made again with the same inode: {}",
			fs::metadata(&again).unwrap().ino() == before
		);
		assert!(repo.worktree_reclaim_abandoned(&again).is_err());
		assert!(again.join("my-work.txt").is_file() && admin.is_dir());
	}

	/// A repository someone made in the tree after the add died is theirs.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_refuses_a_tree_holding_a_repository_of_its_own() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		fs::remove_file(tree.join(".git")).unwrap();
		git(&tree, &["init", "-q", "-b", "main"]);
		let err = repo
			.worktree_reclaim_abandoned(&tree)
			.unwrap_err()
			.to_string();
		assert!(err.contains("`.git` that is not this registration's"), "{err}");
		assert!(tree.join(".git/HEAD").is_file() && tree.join("partial").is_file() && admin.is_dir());
	}

	/// A repository made below the tree's root after the add died (a
	/// `git init` there, or a `.git` file of a linked worktree) is someone's
	/// work: the reclaim refuses and keeps it.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_refuses_a_tree_holding_a_repository_below_its_root() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		for nested in ["vendor/dep", "a/b/c"] {
			let tree = trees.path().join(nested.replace('/', "-"));
			let admin = abandoned_add(&repo, &tree, None);
			let inner = tree.join(nested);
			fs::create_dir_all(&inner).unwrap();
			git(&inner, &["init", "-q", "-b", "main"]);
			fs::write(inner.join("work.txt"), "unpushed\n").unwrap();
			let err = repo
				.worktree_reclaim_abandoned(&tree)
				.unwrap_err()
				.to_string();
			assert!(err.contains("holds a repository ("), "{nested}: {err}");
			assert!(inner.join(".git/HEAD").is_file() && inner.join("work.txt").is_file(), "{nested}");
			assert!(tree.join("partial").is_file() && admin.is_dir(), "{nested}");
		}
	}

	/// A reclaim whose registration cannot be removed leaves the
	/// registration whole and the tree's token, so the next add can still
	/// reclaim it once the registration can go.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_reclaim_whose_registration_cannot_be_removed_can_be_retried() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let _writable = Writable(vec![temp.path().to_owned()]);
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		// A directory without write permission cannot be moved to another
		// parent (its `..` entry would change), except by root.
		fs::set_permissions(&admin, fs::Permissions::from_mode(0o500)).unwrap();
		let probe = repo.info().common_dir.join("probe-move");
		if fs::rename(&admin, &probe).is_ok() {
			fs::rename(&probe, &admin).unwrap();
			fs::set_permissions(&admin, fs::Permissions::from_mode(0o700)).unwrap();
			eprintln!("SKIP: running as root, where nothing stops the registration from moving");
			return;
		}
		assert!(repo.worktree_reclaim_abandoned(&tree).is_err(), "the registration was removed");
		assert!(admin.join(ADD_IN_PROGRESS).is_file() && admin.join("gitdir").is_file());
		assert!(
			tree_mark::get(&tree).unwrap().is_some(),
			"the token went with the registration still there"
		);
		fs::set_permissions(&admin, fs::Permissions::from_mode(0o700)).unwrap();
		let notes = repo.worktree_reclaim_abandoned(&tree).unwrap();
		assert_eq!(notes.len(), 1, "the retry did not reclaim: {notes:?}");
		assert!(!admin.exists() && is_empty_dir(&tree));
	}

	/// A registration whose removal fails part way still leaves git's view
	/// whole: it is moved out of `worktrees/` first, and what cannot be
	/// deleted afterwards is reported, not left as a broken registration.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_registration_that_cannot_be_fully_deleted_still_leaves_gits_view() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let _writable = Writable(vec![temp.path().to_owned()]);
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		// A directory holding a file in a read-only directory: deletable by
		// root alone.
		let stuck = admin.join("stuck");
		fs::create_dir(&stuck).unwrap();
		fs::write(stuck.join("f"), "").unwrap();
		fs::set_permissions(&stuck, fs::Permissions::from_mode(0o500)).unwrap();
		if fs::write(stuck.join("probe"), "").is_ok() {
			fs::set_permissions(&stuck, fs::Permissions::from_mode(0o700)).unwrap();
			eprintln!(
				"SKIP: running as root, where nothing makes the registration impossible to delete"
			);
			return;
		}
		let notes = repo.worktree_reclaim_abandoned(&tree).unwrap();
		assert_eq!(notes.len(), 1, "{notes:?}");
		assert!(notes[0].contains("could not delete the removed registration"), "{notes:?}");
		assert!(!admin.exists(), "the registration stayed in worktrees/");
		let listed = git(repo.root(), &["worktree", "list", "--porcelain"]);
		assert!(!listed.contains(tree.to_str().unwrap()), "{listed}");
		let moved: Vec<_> = fs::read_dir(&repo.info().common_dir)
			.unwrap()
			.map(|entry| entry.unwrap().path())
			.filter(|path| {
				path
					.file_name()
					.unwrap()
					.to_string_lossy()
					.starts_with("omp-removed-worktree-")
			})
			.collect();
		assert_eq!(moved.len(), 1, "{moved:?}");
	}

	/// A commit or a checkout in a dead add's tree is recorded only in its
	/// registration (`HEAD`, `logs/HEAD`); the reclaim refuses rather than
	/// lose it.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_refuses_a_tree_whose_head_moved_or_has_a_reflog() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		// A commit on the detached HEAD the add wrote.
		let committed = trees.path().join("committed");
		let admin = abandoned_add(&repo, &committed, None);
		git(&committed, &[
			"-c",
			"user.name=T",
			"-c",
			"user.email=t@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"mine",
		]);
		let commit = git(&committed, &["rev-parse", "HEAD"]);
		let err = repo
			.worktree_reclaim_abandoned(&committed)
			.unwrap_err()
			.to_string();
		assert!(err.contains("HEAD moved"), "{err}");
		assert_eq!(git(&committed, &["rev-parse", "HEAD"]), commit, "the commit is gone");
		assert!(committed.join("partial").is_file() && admin.is_dir());
		// HEAD moved with no reflog.
		let moved = trees.path().join("moved");
		let admin = abandoned_add(&repo, &moved, None);
		fs::write(admin.join("HEAD"), "ref: refs/heads/elsewhere\n").unwrap();
		let err = repo
			.worktree_reclaim_abandoned(&moved)
			.unwrap_err()
			.to_string();
		assert!(err.contains("HEAD moved"), "{err}");
		assert!(moved.join("partial").is_file() && admin.is_dir());
		// HEAD as the add wrote it, with a reflog.
		let logged = trees.path().join("logged");
		let admin = abandoned_add(&repo, &logged, None);
		fs::create_dir_all(admin.join("logs")).unwrap();
		fs::write(admin.join("logs/HEAD"), "").unwrap();
		let err = repo
			.worktree_reclaim_abandoned(&logged)
			.unwrap_err()
			.to_string();
		assert!(err.contains("reflog"), "{err}");
		assert!(logged.join("partial").is_file() && admin.is_dir());
	}

	/// A bare repository below the tree's root (`git init --bare`, a mirror
	/// clone) is someone's work: the reclaim refuses and keeps it.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_refuses_a_tree_holding_a_bare_repository_below_its_root() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		git(&tree, &["init", "-q", "--bare", "nested/m.git"]);
		let err = repo
			.worktree_reclaim_abandoned(&tree)
			.unwrap_err()
			.to_string();
		assert!(err.contains("holds a repository ("), "{err}");
		assert!(tree.join("nested/m.git/HEAD").is_file() && admin.is_dir());
	}

	/// A filesystem mounted below the tree's root (a bind mount, a tmpfs) is
	/// someone else's: the reclaim refuses and removes nothing, and the
	/// emptying alone, as when the mount appears after the checks, stops at
	/// the mount point too. Making a mount point needs privileges the tests
	/// lack: the builds Job mounts one inside a directory the test user owns
	/// and names it in `PI_VCS_TEST_MOUNT_POINT`; that directory is the tree,
	/// and holds nothing else ([`ProvidedTree`]). Run with `--ignored`.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "needs a mount point inside a directory the test user owns: PI_VCS_TEST_MOUNT_POINT"]
	fn reclaim_refuses_a_tree_holding_a_mount_point() {
		let mount = PathBuf::from(std::env::var("PI_VCS_TEST_MOUNT_POINT").expect(
			"PI_VCS_TEST_MOUNT_POINT names a mount point inside a directory the test user owns",
		));
		let tree = mount.parent().unwrap().to_path_buf();
		let data = mount.join("data");
		let provided = ProvidedTree::take(&tree, &mount, vec![
			tree.join(".git"),
			tree.join("partial"),
			data.clone(),
		]);
		// Device, mount id and mount-root attribute, as `statx` gives them: a
		// bind mount from the same filesystem shares the device.
		let ids = |path: &Path| {
			let name = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
			let mut buf = std::mem::MaybeUninit::<libc::statx>::zeroed();
			// SAFETY: `name` is a live NUL-terminated path and `buf` is
			// writable memory of the size `statx` fills.
			let rc = unsafe {
				libc::statx(
					libc::AT_FDCWD,
					name.as_ptr(),
					libc::AT_SYMLINK_NOFOLLOW,
					libc::STATX_INO | libc::STATX_MNT_ID,
					buf.as_mut_ptr(),
				)
			};
			assert_eq!(rc, 0, "statx {}", path.display());
			// SAFETY: `statx` succeeded.
			let stat = unsafe { buf.assume_init() };
			let root = u64::from(libc::STATX_ATTR_MOUNT_ROOT.cast_unsigned());
			(
				(stat.stx_dev_major, stat.stx_dev_minor),
				stat.stx_mnt_id,
				stat.stx_attributes & root != 0,
			)
		};
		let (inner, outer) = (ids(&mount), ids(&tree));
		assert!(
			inner.2 || inner.0 != outer.0 || inner.1 != outer.1,
			"{} is not a mount point",
			mount.display()
		);
		// With the mount ids `statx` gives, and with those of
		// `/proc/self/fdinfo` alone, as before Linux 5.8: there a bind mount
		// from the tree's own filesystem shows neither another device nor a
		// mount-root attribute, and only the opened directory's mount id
		// tells it.
		for ids in [test_hooks::MountIds::Statx, test_hooks::MountIds::FdinfoOnly] {
			// What the round before this one made.
			provided.clear();
			fs::write(&data, "someone's\n").unwrap();
			let (_temp, repo) = fixture();
			let admin = abandoned_add(&repo, &tree, None);
			test_hooks::set_mount_ids(ids);
			let result = repo.worktree_reclaim_abandoned(&tree);
			test_hooks::clear();
			assert!(
				data.is_file(),
				"{ids:?}: the reclaim emptied the filesystem mounted at {}: {result:?}",
				mount.display()
			);
			let err = result.unwrap_err().to_string();
			assert!(err.contains("holds a filesystem mounted below its root"), "{ids:?}: {err}");
			assert!(
				tree.join("partial").is_file() && tree.join(".git").is_file() && admin.is_dir(),
				"{ids:?}: the reclaim removed something: {err}"
			);
			// The emptying alone.
			test_hooks::set_mount_ids(ids);
			let emptied = tree_dir::TreeDir::open(&tree).unwrap().unwrap().empty();
			test_hooks::clear();
			let err = emptied.unwrap_err().to_string();
			assert!(data.is_file(), "{ids:?}: the emptying removed {}: {err}", data.display());
			assert!(err.contains("mounted below its root"), "{ids:?}: {err}");
		}
	}

	/// A file bind-mounted into the tree is someone else's too: the reclaim
	/// refuses before anything is removed, with the mount ids `statx` gives
	/// and with those of `/proc/self/fdinfo` alone, as before Linux 5.8, where
	/// the file's is read through an `O_PATH` descriptor. The emptying alone
	/// stops at it too. A bind mount needs
	/// privileges the tests lack: the builds Job mounts a file inside a
	/// directory the test user owns and names it in `PI_VCS_TEST_MOUNTED_FILE`;
	/// that directory is the tree, and holds nothing else ([`ProvidedTree`]).
	/// Run with `--ignored`.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "needs a file mounted inside a directory the test user owns: PI_VCS_TEST_MOUNTED_FILE"]
	fn reclaim_refuses_a_tree_holding_a_mounted_file() {
		let file = PathBuf::from(std::env::var("PI_VCS_TEST_MOUNTED_FILE").expect(
			"PI_VCS_TEST_MOUNTED_FILE names a file mounted inside a directory the test user owns",
		));
		let tree = file.parent().unwrap().to_path_buf();
		let provided =
			ProvidedTree::take(&tree, &file, vec![tree.join(".git"), tree.join("partial")]);
		let before = fs::read(&file).unwrap();
		for ids in [test_hooks::MountIds::Statx, test_hooks::MountIds::FdinfoOnly] {
			// What the round before this one made.
			provided.clear();
			let (_temp, repo) = fixture();
			let admin = abandoned_add(&repo, &tree, None);
			test_hooks::set_mount_ids(ids);
			let result = repo.worktree_reclaim_abandoned(&tree);
			test_hooks::clear();
			assert_eq!(fs::read(&file).unwrap(), before, "{ids:?}: the mounted file changed");
			let err = result.unwrap_err().to_string();
			assert!(
				err.contains("holds a filesystem mounted below its root")
					&& err.contains(&file.display().to_string()),
				"{ids:?}: {err}"
			);
			assert!(admin.is_dir(), "{ids:?}: the registration was removed: {err}");
			assert!(
				tree.join("partial").is_file() && tree.join(".git").is_file(),
				"{ids:?}: the reclaim removed something before it refused: {err}"
			);
			assert!(err.contains("nothing was removed"), "{ids:?}: {err}");
			// The emptying alone.
			test_hooks::set_mount_ids(ids);
			let emptied = tree_dir::TreeDir::open(&tree).unwrap().unwrap().empty();
			test_hooks::clear();
			let err = emptied.unwrap_err();
			assert_eq!(fs::read(&file).unwrap(), before, "{ids:?}: the emptying changed the file");
			assert!(
				matches!(tree_dir::stop_of(&err), Some(tree_dir::Stop::Mounted(at))
					if at == Path::new(file.file_name().unwrap())),
				"{ids:?}: {err}"
			);
		}
	}

	/// Rows for the fixtures of the tests above when a run meets what another
	/// run left, or fails midway. Each runs one of those tests in a copy of
	/// this test binary ([`run_copy`]) and checks what the run left.
	#[cfg(target_os = "linux")]
	mod fixture_faults {
		use std::{
			ffi::{OsStr, OsString},
			fs::File,
			os::unix::fs::PermissionsExt,
			process::{Child, ExitStatus},
			thread,
			time::{Duration, Instant},
		};

		use super::*;

		/// What the `git` of [`refusing_git`] says when it refuses.
		const REFUSAL: &str = "this row refuses git worktree list";

		/// Names the `git` that the `git` of [`refusing_git`] runs otherwise.
		const REAL_GIT: &str = "PI_VCS_TEST_FIXTURE_FAULTS_GIT";

		/// How long a row waits for its copy, below the bound nextest gives a
		/// test (4 periods of 60 s).
		const COPY_WAIT: Duration = Duration::from_secs(200);

		/// How long a row waits for a copy it killed to end.
		const KILL_WAIT: Duration = Duration::from_secs(10);

		/// Waits up to `within` for `child` to end; `None` when it did not.
		fn wait_for(child: &mut Child, within: Duration) -> Option<ExitStatus> {
			let deadline = Instant::now() + within;
			loop {
				if let Some(status) = child.try_wait().unwrap() {
					return Some(status);
				}
				if Instant::now() >= deadline {
					return None;
				}
				thread::sleep(Duration::from_millis(20));
			}
		}

		/// Runs the test `test` of the tests above alone, ignored or not, in a
		/// copy of this binary, with `set` in its environment and `work/tmp`
		/// for its temporary directory. Returns how it ended and what it
		/// printed, once it ran that test.
		fn run_copy(work: &Path, test: &str, set: &[(&str, &OsStr)]) -> (ExitStatus, String) {
			let tmp = work.join("tmp");
			fs::create_dir_all(&tmp).unwrap();
			let tests = module_path!()
				.rsplit_once("::")
				.map_or("", |(tests, _)| tests);
			let name = crate::test_common::test_name(tests, test);
			let (out, err) = (work.join("stdout"), work.join("stderr"));
			let mut copy = Command::new(std::env::current_exe().unwrap())
				.args(crate::test_common::KEEP_ENV)
				.args([name.as_str(), "--exact", "--include-ignored", "--nocapture"])
				.arg("--test-threads=1")
				.env("TMPDIR", &tmp)
				.envs(set.iter().copied())
				.stdout(File::create(&out).unwrap())
				.stderr(File::create(&err).unwrap())
				.spawn()
				.unwrap();
			let status = wait_for(&mut copy, COPY_WAIT);
			if status.is_none() {
				let _ = copy.kill();
				let _ = wait_for(&mut copy, KILL_WAIT);
			}
			let text = fs::read_to_string(&out).unwrap() + &fs::read_to_string(&err).unwrap();
			let status = status.unwrap_or_else(|| {
				panic!("the copy running {name} did not end within {COPY_WAIT:?}:\n{text}")
			});
			assert!(text.contains("running 1 test"), "the copy did not run {name}:\n{text}");
			(status, text)
		}

		/// Puts a `git` in `work/bin` that refuses `git worktree list` and runs
		/// the `git` on `PATH` otherwise, which it finds in [`REAL_GIT`].
		/// Returns the environment a copy needs for it: `PATH` with `work/bin`
		/// first, and [`REAL_GIT`].
		fn refusing_git(work: &Path) -> [(&'static str, OsString); 2] {
			let bin = work.join("bin");
			fs::create_dir_all(&bin).unwrap();
			let path = std::env::var_os("PATH").unwrap_or_default();
			let git = std::env::split_paths(&path)
				.map(|dir| dir.join("git"))
				.find(|git| git.is_file())
				.expect("no git on PATH");
			let script = format!(
				r#"#!/bin/sh
previous=
for arg in "$@"; do
	if [ "$previous" = worktree ] && [ "$arg" = list ]; then
		echo '{REFUSAL}' >&2
		exit 1
	fi
	previous=$arg
done
exec "${REAL_GIT}" "$@"
"#
			);
			fs::write(bin.join("git"), script).unwrap();
			fs::set_permissions(bin.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
			let path =
				std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&path))).unwrap();
			[("PATH", path), (REAL_GIT, git.into_os_string())]
		}

		/// Every path below `dir`, and each directory at or below it that could
		/// not be listed, with the error.
		fn below(dir: &Path) -> (Vec<PathBuf>, Vec<String>) {
			let (mut found, mut unlisted) = (Vec::new(), Vec::new());
			let entries = match fs::read_dir(dir) {
				Ok(entries) => entries,
				Err(err) => {
					unlisted.push(format!("{}: {err}", dir.display()));
					return (found, unlisted);
				},
			};
			for entry in entries {
				let entry = match entry {
					Ok(entry) => entry,
					Err(err) => {
						unlisted.push(format!("{}: {err}", dir.display()));
						continue;
					},
				};
				let path = entry.path();
				if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
					let (more, more_unlisted) = below(&path);
					found.extend(more);
					unlisted.extend(more_unlisted);
				}
				found.push(path);
			}
			(found, unlisted)
		}

		/// Gives the owner every permission on `dir` and each directory below
		/// it, each before it lists it, so the row's own temporary directory
		/// can go.
		fn make_writable(dir: &Path) {
			if !fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir()) {
				return;
			}
			let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
			for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
				make_writable(&entry.path());
			}
		}

		/// Runs [`make_writable`] on its directory when it drops: before the
		/// row's temporary directory drops, also when the row fails or its
		/// copy does not end.
		struct RestoreModes(PathBuf);

		impl Drop for RestoreModes {
			fn drop(&mut self) {
				make_writable(&self.0);
			}
		}

		/// A run of the mounted-file test given a tree that holds another
		/// run's checkout beside the file refuses the tree and removes
		/// nothing. The file is not mounted here: the run looks at the tree
		/// before it looks at the file.
		#[test]
		fn a_mounted_file_run_given_a_tree_another_run_holds_removes_nothing() {
			let work = tempfile::tempdir().unwrap();
			let tree = work.path().join("tree");
			let file = tree.join("mounted");
			let theirs = [
				(tree.join(".git"), "gitdir: another run's registration\n"),
				(tree.join("partial/work.txt"), "another run's work\n"),
				(file.clone(), "the file\n"),
			];
			for (path, text) in &theirs {
				fs::create_dir_all(path.parent().unwrap()).unwrap();
				fs::write(path, text).unwrap();
			}
			let (status, text) = run_copy(
				work.path(),
				"reclaim_refuses_a_tree_holding_a_mounted_file",
				&[("PI_VCS_TEST_MOUNTED_FILE", file.as_os_str())],
			);
			let lost: Vec<_> = theirs
				.iter()
				.filter(|(path, text)| fs::read_to_string(path).ok().as_deref() != Some(*text))
				.map(|(path, _)| path.display().to_string())
				.collect();
			assert!(lost.is_empty(), "the run removed or changed {lost:?} ({status}):\n{text}");
			assert!(
				!status.success() && text.contains("this run removed nothing"),
				"the run did not refuse the tree ({status}):\n{text}"
			);
		}

		/// The test of a registration that cannot be fully deleted fails
		/// midway, once a directory of that registration is read-only, and its
		/// temporary directories still go. It fails at its
		/// `git worktree list`, which the `git` of [`refusing_git`] refuses.
		#[test]
		fn a_permission_test_failing_midway_leaves_no_read_only_directory() {
			// SAFETY: `geteuid` takes nothing and cannot fail.
			if unsafe { libc::geteuid() } == 0 {
				eprintln!("SKIP: running as root, where the test makes nothing read-only");
				return;
			}
			let work = tempfile::tempdir().unwrap();
			let tmp = work.path().join("tmp");
			let _restore = RestoreModes(tmp.clone());
			let set = refusing_git(work.path());
			let set = set
				.each_ref()
				.map(|(name, value)| (*name, value.as_os_str()));
			let (status, text) = run_copy(
				work.path(),
				"a_registration_that_cannot_be_fully_deleted_still_leaves_gits_view",
				&set,
			);
			let (left, unlisted) = below(&tmp);
			assert!(
				!status.success() && text.contains(REFUSAL),
				"the test did not fail at the refused git worktree list ({status}):\n{text}"
			);
			assert!(unlisted.is_empty(), "could not list what the failed test left: {unlisted:?}");
			assert!(left.is_empty(), "the failed test left {left:?}");
		}
	}

	/// An `unlinkat` the system refuses with `EBUSY` where no mount is (what
	/// an NFS client does to its `.nfs…` name for a deleted file still open,
	/// or a FUSE daemon's answer) stops the emptying with the entry and the
	/// error, not as a mount point. No test can make NFS do that here, so a
	/// test hook makes the unlink of `partial` fail with `EBUSY`.
	#[cfg(target_os = "linux")]
	#[test]
	fn an_unlink_refused_where_no_mount_is_keeps_its_error() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		test_hooks::set_unlink_error(|name| (name == Path::new("partial")).then_some(libc::EBUSY));
		let result = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		let err = result.unwrap_err().to_string();
		assert!(
			err.contains(&format!(
				"has an entry the system would not remove ({}: ",
				tree.join("partial").display()
			)) && err.contains("os error 16")
				&& !err.contains("mounted"),
			"{err}"
		);
		assert!(err.contains("what the emptying reached before it is gone"), "{err}");
		assert!(tree.join("partial").is_file() && admin.is_dir(), "{err}");
	}

	/// A directory the emptying emptied and then could not remove (a FUSE
	/// daemon's or an SMB server's `EBUSY`, which is no mount) is named with
	/// its error, and the message says it was emptied, not that nothing there
	/// was touched. A test hook makes the rmdir of `src` fail, as no test can
	/// make FUSE or SMB do here.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_directory_emptied_and_then_not_removed_is_said_to_be_emptied() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		fs::create_dir(tree.join("src")).unwrap();
		fs::write(tree.join("src/main.rs"), "fn main() {}\n").unwrap();
		test_hooks::set_unlink_error(|name| (name == Path::new("src")).then_some(libc::EBUSY));
		let result = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		let err = result.unwrap_err().to_string();
		assert!(
			err.contains(&format!(
				"has an entry the system would not remove ({}: ",
				tree.join("src").display()
			)) && err.contains("os error 16")
				&& !err.contains("mounted"),
			"{err}"
		);
		assert!(
			err.contains("That directory was emptied and then not removed")
				&& !err.contains("Nothing at that entry"),
			"{err}"
		);
		assert!(
			tree.join("src").is_dir() && !tree.join("src/main.rs").exists() && admin.is_dir(),
			"{err}"
		);
	}

	/// A directory that still holds entries when the emptying removes it
	/// (`ENOTEMPTY`: an NFS client's `.nfs…` name for a file still open, or
	/// an entry made meanwhile) is not said to be emptied. Here a real entry
	/// is made in `src` while the emptying removes `src/main.rs`, after it
	/// listed `src`, so the rmdir of `src` gets a real `ENOTEMPTY`.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_directory_left_with_entries_is_not_said_to_be_emptied() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		fs::create_dir(tree.join("src")).unwrap();
		fs::write(tree.join("src/main.rs"), "fn main() {}\n").unwrap();
		let late = tree.join("src/late");
		let made = late.clone();
		test_hooks::set_unlink_error(move |name| {
			if name == Path::new("main.rs") {
				fs::write(&made, "made meanwhile\n").unwrap();
			}
			None
		});
		let result = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		let err = result.unwrap_err().to_string();
		assert!(
			err.contains(&format!(
				"has an entry the system would not remove ({}: ",
				tree.join("src").display()
			)) && err.contains(&format!("os error {}", libc::ENOTEMPTY)),
			"{err}"
		);
		assert!(
			err.contains("the directory still holds entries it did not remove")
				&& !err.contains("That directory was emptied")
				&& !err.contains("Nothing at that entry"),
			"{err}"
		);
		assert!(late.is_file() && !tree.join("src/main.rs").exists() && admin.is_dir(), "{err}");
	}

	/// An error of the emptying that is no stop (a subdirectory it may not
	/// open, here made `0o000` between the check walk and the emptying) gets
	/// the same context as a stop: the tree, the registration, what is gone
	/// and that the registration stays.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_bare_error_of_the_emptying_gets_the_context_of_a_stop() {
		use std::os::unix::fs::PermissionsExt;
		// SAFETY: `geteuid` has no preconditions.
		if unsafe { libc::geteuid() } == 0 {
			eprintln!("SKIP: root opens a directory of mode 0o000");
			return;
		}
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		fs::create_dir(tree.join("sub")).unwrap();
		fs::write(tree.join("sub/file"), "x\n").unwrap();
		let sub = tree.join("sub");
		let locked = sub.clone();
		test_hooks::set_before_tree_removal(move |_| {
			fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
		});
		let result = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		fs::set_permissions(&sub, fs::Permissions::from_mode(0o755)).unwrap();
		let err = result.unwrap_err().to_string();
		assert!(
			err.contains(&format!(
				"emptying '{}', the partial tree of an interrupted worktree add",
				tree.display()
			)) && err.contains("failed: Permission denied (os error 13)")
				&& err.contains(
					"What the emptying reached before it failed is gone, and the registration stays"
				),
			"{err}"
		);
		assert!(sub.join("file").is_file() && admin.is_dir(), "{err}");
	}

	/// A stop of the emptying that names no entry (no mount ids, here made
	/// to fail between the check walk and the emptying) says nothing of an
	/// entry.
	#[cfg(target_os = "linux")]
	#[test]
	fn an_emptying_stop_that_names_no_entry_says_nothing_of_one() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		test_hooks::set_before_tree_removal(|_| {
			test_hooks::set_mount_ids(test_hooks::MountIds::None);
		});
		let result = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		let err = result.unwrap_err().to_string();
		assert!(
			err.contains("stopped: it is on a system that reports no mount ids")
				&& err.contains("What the emptying reached before it stopped is gone")
				&& !err.contains("that entry"),
			"{err}"
		);
		assert!(admin.is_dir(), "{err}");
	}

	/// A symlink below the tree's root is removed itself, never followed:
	/// what it points to outside the tree stays. Some kernels (gVisor) follow
	/// a symlink for `O_DIRECTORY` even with `O_NOFOLLOW`, so the walks decide
	/// by the entry's type before they open anything.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_removes_a_symlink_below_the_root_and_nothing_it_points_to() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let victim = trees.path().join("victim");
		fs::create_dir_all(victim.join("deeper")).unwrap();
		fs::write(victim.join("theirs.txt"), "theirs\n").unwrap();
		fs::write(victim.join("deeper/more.txt"), "theirs\n").unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		fs::create_dir(tree.join("sub")).unwrap();
		std::os::unix::fs::symlink(&victim, tree.join("data")).unwrap();
		std::os::unix::fs::symlink(&victim, tree.join("sub/data")).unwrap();
		std::os::unix::fs::symlink(victim.join("theirs.txt"), tree.join("file")).unwrap();
		let result = repo.worktree_reclaim_abandoned(&tree);
		assert!(
			victim.join("theirs.txt").is_file() && victim.join("deeper/more.txt").is_file(),
			"the reclaim removed files outside the tree through a symlink: {result:?}"
		);
		assert_eq!(result.unwrap().len(), 1);
		assert!(is_empty_dir(&tree) && !admin.exists());
	}

	/// A symlink cycle below the root (`loop -> .`, `up -> ..`) is not walked
	/// into: the reclaim finishes, removes the symlinks and keeps what is
	/// beside the tree.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_finishes_on_a_symlink_cycle_below_the_root() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		fs::write(trees.path().join("beside.txt"), "beside\n").unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		fs::create_dir(tree.join("sub")).unwrap();
		std::os::unix::fs::symlink(".", tree.join("loop")).unwrap();
		std::os::unix::fs::symlink("..", tree.join("sub/up")).unwrap();
		std::os::unix::fs::symlink("..", tree.join("up")).unwrap();
		let result = repo.worktree_reclaim_abandoned(&tree);
		assert!(trees.path().join("beside.txt").is_file(), "the reclaim left the tree: {result:?}");
		assert_eq!(result.unwrap().len(), 1);
		assert!(is_empty_dir(&tree) && !admin.exists());
	}

	/// A directory swapped for a symlink after its type was read and before
	/// it is opened, in the walk or in the emptying, stops the reclaim: the
	/// opened directory must be the one read, so nothing outside the tree
	/// is removed.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_directory_swapped_for_a_symlink_before_its_open_stops_the_reclaim() {
		for swap_at in [1, 2] {
			let (_temp, repo) = fixture();
			let trees = tempfile::tempdir().unwrap();
			let victim = trees.path().join("victim");
			fs::create_dir(&victim).unwrap();
			fs::write(victim.join("theirs.txt"), "theirs\n").unwrap();
			let tree = trees.path().join("wt");
			let admin = abandoned_add(&repo, &tree, None);
			fs::create_dir(tree.join("sub")).unwrap();
			fs::write(tree.join("sub/mine.txt"), "mine\n").unwrap();
			let (sub, target) = (tree.join("sub"), victim.clone());
			let mut opens = 0;
			// The walk opens `sub` first, then the emptying.
			test_hooks::set_before_entry_open(move |name| {
				if name == Path::new("sub") {
					opens += 1;
					if opens == swap_at {
						fs::remove_dir_all(&sub).unwrap();
						std::os::unix::fs::symlink(&target, &sub).unwrap();
					}
				}
			});
			let result = repo.worktree_reclaim_abandoned(&tree);
			test_hooks::clear();
			assert!(
				victim.join("theirs.txt").is_file(),
				"swap at open {swap_at}: the reclaim removed a file outside the tree: {result:?}"
			);
			let err = result.unwrap_err().to_string();
			assert!(
				err.contains("has an entry that changed while the reclaim walked it ("),
				"swap at open {swap_at}: {err}"
			);
			if swap_at == 1 {
				assert!(admin.is_dir() && tree.join("partial").is_file(), "the walk removed something");
			}
		}
	}

	/// Another directory renamed into an entry's place after its type was read
	/// and before it is opened stops the reclaim: the opened directory must be
	/// the one read (same device and inode), so the directory renamed in, which
	/// was outside the tree, keeps its files. Unlike a swap for a symlink, no
	/// `O_NOFOLLOW` stops this one; only that check does.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_directory_renamed_into_an_entrys_place_before_its_open_stops_the_reclaim() {
		for swap_at in [1, 2] {
			let (_temp, repo) = fixture();
			let trees = tempfile::tempdir().unwrap();
			let theirs = trees.path().join("theirs");
			fs::create_dir(&theirs).unwrap();
			fs::write(theirs.join("theirs.txt"), "theirs\n").unwrap();
			let tree = trees.path().join("wt");
			let admin = abandoned_add(&repo, &tree, None);
			fs::create_dir(tree.join("sub")).unwrap();
			fs::write(tree.join("sub/mine.txt"), "mine\n").unwrap();
			let (sub, aside, outside) = (tree.join("sub"), trees.path().join("aside"), theirs);
			let mut opens = 0;
			// The walk opens `sub` first, then the emptying.
			test_hooks::set_before_entry_open(move |name| {
				if name == Path::new("sub") {
					opens += 1;
					if opens == swap_at {
						fs::rename(&sub, &aside).unwrap();
						fs::rename(&outside, &sub).unwrap();
					}
				}
			});
			let result = repo.worktree_reclaim_abandoned(&tree);
			test_hooks::clear();
			assert!(
				tree.join("sub/theirs.txt").is_file(),
				"swap at open {swap_at}: the reclaim emptied a directory renamed into the tree: \
				 {result:?}"
			);
			let err = result.unwrap_err().to_string();
			assert!(
				err.contains("has an entry that changed while the reclaim walked it ("),
				"swap at open {swap_at}: {err}"
			);
			if swap_at == 1 {
				assert!(admin.is_dir() && tree.join("partial").is_file(), "the walk removed something");
				assert!(err.contains("nothing was removed"), "{err}");
			}
		}
	}

	/// A `.git` in the tree's root that is a FIFO is refused, never opened. The
	/// test watches the FIFO while the reclaim runs on another thread: a
	/// reader waiting in its open lets a non-blocking writer open succeed, so a
	/// reclaim that waits in its open of the FIFO fails the test at once, by
	/// name, rather than waiting for a writer. A non-blocking open holds the
	/// reader for too short a time to be seen reliably.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_refuses_a_fifo_named_git_without_opening_it() {
		use std::os::unix::{ffi::OsStringExt, fs::OpenOptionsExt};
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		let fifo = tree.join(".git");
		fs::remove_file(&fifo).unwrap();
		let name = std::ffi::CString::new(fifo.clone().into_os_string().into_vec()).unwrap();
		// SAFETY: `name` is a live NUL-terminated path.
		assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o644) }, 0);
		let (root, target) = (repo.root().to_path_buf(), tree.clone());
		let reclaim = std::thread::spawn(move || {
			GitRepo::require(&root)
				.unwrap()
				.worktree_reclaim_abandoned(&target)
				.map_err(|err| err.to_string())
		});
		while !reclaim.is_finished() {
			match fs::OpenOptions::new()
				.write(true)
				.custom_flags(libc::O_NONBLOCK)
				.open(&fifo)
			{
				Ok(_writer) => panic!("the reclaim opened the FIFO named .git and waited for a writer"),
				Err(err) if err.raw_os_error() == Some(libc::ENXIO) => std::thread::yield_now(),
				Err(err) => panic!("{err}"),
			}
		}
		let err = reclaim.join().unwrap().unwrap_err();
		assert!(err.contains("holds a `.git` that is not this registration's"), "{err}");
		assert!(tree.join("partial").is_file() && admin.is_dir());
	}

	/// A tree deeper than the walks go is refused before anything is removed,
	/// with the registration named, as every other refusal.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_refuses_a_tree_deeper_than_it_walks() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		let mut deep = tree.clone();
		for _ in 0..=tree_dir::MAX_DEPTH {
			deep.push("d");
		}
		fs::create_dir_all(&deep).unwrap();
		let err = repo
			.worktree_reclaim_abandoned(&tree)
			.unwrap_err()
			.to_string();
		assert!(
			err.contains(&format!("more than {} directories deep", tree_dir::MAX_DEPTH))
				&& err.contains("nothing was removed")
				&& err.contains(&admin.display().to_string()),
			"{err}"
		);
		assert!(deep.is_dir() && tree.join("partial").is_file() && admin.is_dir());
	}

	/// Without `statx`'s mount ids (a kernel before 5.8) the walks take each
	/// directory's mount id from `/proc/self/fdinfo`, and a plain reclaim goes
	/// on; with no mount id at all the reclaim refuses, since a filesystem
	/// mounted in the tree could not be told from the tree's own.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_takes_mount_ids_from_fdinfo_and_refuses_without_any() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		fs::create_dir_all(tree.join("sub/deeper")).unwrap();
		test_hooks::set_mount_ids(test_hooks::MountIds::None);
		let refused = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		let err = refused.unwrap_err().to_string();
		assert!(err.contains("reports no mount ids") && err.contains("nothing was removed"), "{err}");
		assert!(tree.join("sub/deeper").is_dir() && admin.is_dir());
		test_hooks::set_mount_ids(test_hooks::MountIds::FdinfoOnly);
		let notes = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		assert_eq!(notes.unwrap().len(), 1);
		assert!(is_empty_dir(&tree) && !admin.exists());
	}

	/// A bare-looking directory (`HEAD`, `objects`, `refs`) that the add's
	/// commit tracks, such as a test fixture, is the add's own checkout and
	/// goes with the tree; one at the tree's root that the commit does not
	/// track (`git init --bare .` after the kill) is refused.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_empties_a_tracked_bare_fixture_and_refuses_an_untracked_bare_root() {
		let (temp, repo) = fixture();
		let fixture_dir = temp.path().join("tests/testrepo.git");
		for dir in ["objects/info", "refs/heads"] {
			fs::create_dir_all(fixture_dir.join(dir)).unwrap();
		}
		fs::write(fixture_dir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
		fs::write(fixture_dir.join("objects/info/packs"), "\n").unwrap();
		fs::write(fixture_dir.join("refs/heads/main"), "0000000000000000000000000000000000000000\n")
			.unwrap();
		git(temp.path(), &["add", "tests"]);
		git(temp.path(), &["commit", "-qm", "fixture"]);
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		// What the checkout wrote before the add was killed.
		let copy = tree.join("tests/testrepo.git");
		for dir in ["objects/info", "refs/heads"] {
			fs::create_dir_all(copy.join(dir)).unwrap();
		}
		fs::copy(fixture_dir.join("HEAD"), copy.join("HEAD")).unwrap();
		let notes = repo.worktree_reclaim_abandoned(&tree).unwrap();
		assert_eq!(notes.len(), 1, "{notes:?}");
		assert!(is_empty_dir(&tree) && !admin.exists());
		// Not tracked, at the root.
		let admin = abandoned_add(&repo, &tree, None);
		git(&tree, &["init", "-q", "--bare", "."]);
		let err = repo
			.worktree_reclaim_abandoned(&tree)
			.unwrap_err()
			.to_string();
		assert!(err.contains("holds a repository ("), "{err}");
		assert!(tree.join("HEAD").is_file() && tree.join("partial").is_file() && admin.is_dir());
	}

	/// An add killed after it wrote `gitdir` and before `HEAD` left a
	/// registration with no `HEAD` (or an empty one): nothing could commit
	/// through it, so it is reclaimed.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_takes_a_registration_whose_head_was_never_written() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		for (name, empty) in [("missing", false), ("empty", true)] {
			let tree = trees.path().join(name);
			let admin = abandoned_add(&repo, &tree, None);
			if empty {
				fs::write(admin.join("HEAD"), "").unwrap();
			} else {
				fs::remove_file(admin.join("HEAD")).unwrap();
			}
			let notes = repo.worktree_reclaim_abandoned(&tree).unwrap();
			assert_eq!(notes.len(), 1, "{name}: {notes:?}");
			assert!(is_empty_dir(&tree) && !admin.exists(), "{name}");
		}
	}

	/// Refs of the worktree's own (`refs/bisect/*`, `refs/worktree/*`) live
	/// in its registration: the reclaim refuses rather than lose them.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_refuses_a_registration_holding_refs_of_its_own() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		fs::create_dir_all(admin.join("refs/bisect")).unwrap();
		fs::write(admin.join("refs/bisect/bad"), format!("{head}\n")).unwrap();
		let err = repo
			.worktree_reclaim_abandoned(&tree)
			.unwrap_err()
			.to_string();
		assert!(err.contains("refs of the worktree's own"), "{err}");
		assert!(tree.join("partial").is_file() && admin.join("refs/bisect/bad").is_file());
	}

	/// The walks hold only the descriptors of the directories above the one
	/// they read, so a tree with many sibling directories is reclaimed under
	/// a low descriptor limit. The limit is set in a child process of this
	/// test binary, which runs [`wide_tree_under_a_low_descriptor_limit`].
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_of_a_wide_tree_needs_few_descriptors() {
		use std::os::unix::process::CommandExt;
		let mut child = std::process::Command::new(std::env::current_exe().unwrap());
		child
			.args(crate::test_common::KEEP_ENV)
			.args([
				"--exact",
				"git::mutate::tests::wide_tree_under_a_low_descriptor_limit",
				"--ignored",
				"--nocapture",
				"--test-threads=1",
			])
			.env("PI_VCS_TEST_WIDE_TREE_CHILD", "1");
		// SAFETY: `setrlimit` is async-signal-safe and touches only the child.
		unsafe {
			child.pre_exec(|| {
				let limit = libc::rlimit { rlim_cur: 128, rlim_max: 128 };
				if libc::setrlimit(libc::RLIMIT_NOFILE, &limit) != 0 {
					return Err(io::Error::last_os_error());
				}
				Ok(())
			});
		}
		let output = child.output().unwrap();
		let text = String::from_utf8_lossy(&output.stdout);
		assert!(output.status.success(), "{text}{}", String::from_utf8_lossy(&output.stderr));
		assert!(text.contains("1 passed"), "the child ran no test: {text}");
	}

	/// Run by [`reclaim_of_a_wide_tree_needs_few_descriptors`] under a
	/// descriptor limit of 128.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "run by reclaim_of_a_wide_tree_needs_few_descriptors, under a low descriptor limit"]
	fn wide_tree_under_a_low_descriptor_limit() {
		assert_eq!(
			std::env::var("PI_VCS_TEST_WIDE_TREE_CHILD").as_deref(),
			Ok("1"),
			"run through reclaim_of_a_wide_tree_needs_few_descriptors"
		);
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		for n in 0..1000 {
			fs::create_dir_all(tree.join(format!("node_modules/pkg{n}/lib"))).unwrap();
		}
		let notes = repo.worktree_reclaim_abandoned(&tree).unwrap();
		assert_eq!(notes.len(), 1, "{notes:?}");
		assert!(is_empty_dir(&tree) && !admin.exists());
	}

	/// A registration an earlier reclaim moved out of `worktrees/` and did not
	/// delete (killed between the move and the delete) goes at the next add.
	#[cfg(unix)]
	#[test]
	fn a_reclaim_deletes_registrations_earlier_reclaims_moved() {
		let (_temp, repo) = fixture();
		let common = repo.info().common_dir.clone();
		let left = common.join("omp-removed-worktree-wt-123-456");
		fs::create_dir_all(left.join("logs")).unwrap();
		fs::write(left.join("gitdir"), "/nowhere/.git\n").unwrap();
		fs::write(left.join("logs/HEAD"), "").unwrap();
		let trees = tempfile::tempdir().unwrap();
		assert!(
			repo
				.worktree_reclaim_abandoned(&trees.path().join("unrelated"))
				.unwrap()
				.is_empty()
		);
		assert!(!left.exists(), "a moved registration was left behind");
	}

	/// A reclaim lets go of the dead add's marker before it deletes the moved
	/// registration: on NFS a file still open when it is deleted is renamed
	/// `.nfs…` instead, and its directory cannot go.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_reclaim_lets_go_of_the_marker_before_deleting_the_moved_registration() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let _admin = abandoned_add(&repo, &tree, None);
		let seen = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
		let record = std::rc::Rc::clone(&seen);
		test_hooks::set_after_registration_moved(move |moved| {
			let marker = fs::OpenOptions::new()
				.read(true)
				.write(true)
				.open(moved.join(ADD_IN_PROGRESS))
				.unwrap();
			record.borrow_mut().push(marker.try_lock().is_ok());
		});
		let result = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		assert!(result.is_ok(), "{result:?}");
		assert_eq!(
			*seen.borrow(),
			vec![true],
			"the marker was still held when the moved registration was deleted"
		);
	}

	/// An add of the same path that starts after the dead add's registration
	/// moved sets its own token on the tree; the reclaim removes no token, so
	/// that one stays.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_reclaim_keeps_a_token_another_add_set_after_the_move() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let _admin = abandoned_add(&repo, &tree, None);
		let theirs = std::rc::Rc::new(std::cell::RefCell::new(None));
		let record = std::rc::Rc::clone(&theirs);
		let path = tree.clone();
		test_hooks::set_after_registration_moved(move |_| {
			*record.borrow_mut() = Some(tree_mark::set(&path).unwrap());
		});
		let result = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		assert!(result.is_ok(), "{result:?}");
		let theirs = theirs.borrow().clone();
		assert!(theirs.is_some(), "the seam did not run");
		assert_eq!(tree_mark::get(&tree).unwrap(), theirs, "the other add's token was cleared");
	}

	/// `reset_tree` keeps a directory that was there before the add (a
	/// mount point, say) with the mode it had, and makes the add's own
	/// directory again, writable, whatever mode a clone copied onto it.
	#[cfg(unix)]
	#[test]
	fn reset_tree_keeps_a_directory_that_was_there_and_remakes_its_own_writable() {
		use std::os::unix::fs::{MetadataExt, PermissionsExt};
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let common = repo.info().common_dir.clone();
		let kept = trees.path().join("kept");
		fs::create_dir(&kept).unwrap();
		fs::set_permissions(&kept, fs::Permissions::from_mode(0o750)).unwrap();
		let inode = fs::metadata(&kept).unwrap().ino();
		let made = trees.path().join("made");
		let mut pendings = Vec::new();
		for tree in [&kept, &made] {
			let pending = PendingWorktree::begin(tree, &common, &head, None).unwrap();
			fs::write(tree.join("copied"), "partial\n").unwrap();
			// What a clone of a source whose root is 0500 leaves.
			fs::set_permissions(tree, fs::Permissions::from_mode(0o500)).unwrap();
			pending.reset_tree().unwrap();
			pendings.push(pending);
		}
		assert_eq!(pendings.len(), 2);
		let meta = fs::metadata(&kept).unwrap();
		assert_eq!((meta.ino(), meta.mode() & 0o777), (inode, 0o750), "the directory that was there");
		assert!(is_empty_dir_any(&kept));
		assert!(is_empty_dir_any(&made));
		fs::write(made.join("written"), "").expect("the add's own directory was left unwritable");
		#[cfg(target_os = "linux")]
		for tree in [&kept, &made] {
			assert!(
				tree_mark::get(tree).unwrap().is_some(),
				"{} was not marked afresh",
				tree.display()
			);
		}
	}

	/// A directory that was there before the add and that a failed clone
	/// attempt removed (pi-iso removes a removable destination) is made again
	/// with the mode it had.
	#[cfg(unix)]
	#[test]
	fn reset_tree_makes_a_removed_directory_that_was_there_again_with_its_mode() {
		use std::os::unix::fs::PermissionsExt;
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let kept = trees.path().join("kept");
		fs::create_dir(&kept).unwrap();
		fs::set_permissions(&kept, fs::Permissions::from_mode(0o750)).unwrap();
		let pending = PendingWorktree::begin(&kept, &repo.info().common_dir, &head, None).unwrap();
		fs::remove_dir_all(&kept).unwrap();
		pending.reset_tree().unwrap();
		let mode = fs::metadata(&kept).unwrap().permissions().mode() & 0o777;
		assert_eq!(mode, 0o750, "made again with mode {mode:o}");
		assert!(is_empty_dir_any(&kept));
	}

	/// A finished add leaves no token on its tree.
	#[cfg(target_os = "linux")]
	#[test]
	fn finish_clears_the_token() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let mut pending =
			PendingWorktree::begin(&tree, &repo.info().common_dir, &head, None).unwrap();
		assert!(tree_mark::get(&tree).unwrap().is_some(), "begin set no token");
		pending.link().unwrap();
		assert!(pending.finish(None).is_empty());
		assert_eq!(tree_mark::get(&tree).unwrap(), None);
	}

	/// Whether `dir` is an empty directory, on every unix.
	#[cfg(unix)]
	fn is_empty_dir_any(dir: &Path) -> bool {
		fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_none())
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_leaves_a_registration_whose_marker_changed_after_it_was_opened() {
		let (_temp, repo) = fixture();
		let common = repo.info().common_dir.clone();
		let trees = tempfile::tempdir().unwrap();
		// The add finishes between the reclaim's open and its lock.
		let done = trees.path().join("done");
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let mut pending = PendingWorktree::begin(&done, &common, &head, Some("in use")).unwrap();
		pending.link().unwrap();
		fs::write(done.join("work"), "finished\n").unwrap();
		let open = |path: &Path| {
			fs::OpenOptions::new()
				.read(true)
				.write(true)
				.open(path)
				.unwrap()
		};
		let stale = open(&pending.admin.join(ADD_IN_PROGRESS));
		let admin = pending.admin.clone();
		assert!(pending.finish(Some("in use")).is_empty());
		drop(pending);
		assert_eq!(reclaim_with_marker(&common, &admin, &done, stale).unwrap(), None);
		assert!(done.join("work").is_file() && admin.is_dir(), "a finished add was removed");
		// Another add took the registration's marker after the reclaim opened
		// the dead add's: its record still matches the tree.
		let dead = trees.path().join("dead");
		let admin = abandoned_add(&repo, &dead, None);
		let marker = admin.join(ADD_IN_PROGRESS);
		let stale = open(&marker);
		let record = fs::read(&marker).unwrap();
		fs::remove_file(&marker).unwrap();
		fs::write(&marker, &record).unwrap();
		let holder = open(&marker);
		holder.lock().unwrap();
		assert_eq!(reclaim_with_marker(&common, &admin, &dead, stale).unwrap(), None);
		assert!(dead.join("partial").is_file() && admin.is_dir(), "a taken registration was removed");
		// Control: the same registration, once its holder lets go, is the dead
		// add's and goes.
		release(holder);
		let fresh = open(&marker);
		assert!(
			reclaim_with_marker(&common, &admin, &dead, fresh)
				.unwrap()
				.is_some()
		);
		assert!(is_empty_dir(&dead) && !admin.exists());
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_resolves_a_relative_gitdir_against_the_registration() {
		let (temp, repo) = fixture();
		let tree = temp.path().join("inner-wt");
		let admin = abandoned_add(&repo, &tree, None);
		// What `git worktree repair` writes under `worktree.useRelativePaths`:
		// the path from the registration (`.git/worktrees/<id>`) to the tree.
		fs::write(admin.join("gitdir"), "../../../inner-wt/.git\n").unwrap();
		assert_eq!(
			registered_tree(&admin).map(|tree| resolve_leaf(&tree)),
			Some(resolve_leaf(&tree))
		);
		assert_eq!(repo.worktree_reclaim_abandoned(&tree).unwrap().len(), 1);
		assert!(is_empty_dir(&tree) && !admin.exists());
	}

	/// The tree swapped for a symlink to someone's directory between the
	/// reclaim's checks and its removal: nothing is removed through the
	/// symlink; the add's own tree, moved away, is what gets emptied.
	#[cfg(target_os = "linux")]
	#[test]
	fn reclaim_removes_nothing_through_a_symlink_swapped_in_after_the_checks() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let _admin = abandoned_add(&repo, &tree, None);
		let victim = trees.path().join("victim");
		fs::create_dir(&victim).unwrap();
		fs::write(victim.join("theirs.txt"), "not the add's\n").unwrap();
		let moved = trees.path().join("wt-moved");
		let (from, to, target) = (tree.clone(), moved.clone(), victim.clone());
		test_hooks::set_before_tree_removal(move |_| {
			fs::rename(&from, &to).unwrap();
			std::os::unix::fs::symlink(&target, &from).unwrap();
		});
		let result = repo.worktree_reclaim_abandoned(&tree);
		test_hooks::clear();
		assert!(
			victim.join("theirs.txt").is_file(),
			"the reclaim removed a file through the symlink swapped in: {result:?}"
		);
		assert!(
			fs::symlink_metadata(&tree)
				.unwrap()
				.file_type()
				.is_symlink()
		);
		assert!(is_empty_dir(&moved), "the add's own tree, moved away, was not emptied: {result:?}");
	}

	/// A failed add through a link empties only the directory the link led to
	/// when the add read the destination as empty. Here, just after that read,
	/// the directory is renamed away and another directory of the caller's,
	/// holding a file, takes its path; then the checkout fails. That other
	/// directory keeps its file, and the link stays. The controls: the swap
	/// ran, and the add failed.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_failed_add_never_empties_a_directory_swapped_in_after_the_destination_was_read() {
		use std::os::unix::fs::{MetadataExt, symlink};
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitattributes"), "a filter=fail\n").unwrap();
		git(temp.path(), &["add", ".gitattributes"]);
		git(temp.path(), &["commit", "-qm", "Fail the checkout of a"]);
		git(temp.path(), &["config", "filter.fail.smudge", "exit 9"]);
		git(temp.path(), &["config", "filter.fail.required", "true"]);
		let dirs = tempfile::tempdir().unwrap();
		let initial = dirs.path().join("initial-empty");
		let moved = dirs.path().join("initial-moved");
		let other = dirs.path().join("other");
		let link = dirs.path().join("link");
		fs::create_dir(&initial).unwrap();
		fs::create_dir(&other).unwrap();
		fs::write(other.join("keep.txt"), "the caller's file\n").unwrap();
		let other_inode = fs::metadata(&other).unwrap().ino();
		symlink(&initial, &link).unwrap();
		let swapped = std::rc::Rc::new(std::cell::Cell::new(false));
		let record = std::rc::Rc::clone(&swapped);
		let (old_path, away, populated) = (initial.clone(), moved, other);
		test_hooks::set_after_destination_checked(move |_| {
			fs::rename(&old_path, &away).unwrap();
			fs::rename(&populated, &old_path).unwrap();
			record.set(true);
		});
		let result = repo.worktree_add(&link, "HEAD", WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Off,
			keep_changes: false,
			lock:         None,
		});
		test_hooks::clear();
		assert!(swapped.get(), "control: the swap did not run");
		assert!(result.is_err(), "control: the add through a failing filter succeeded");
		assert_eq!(
			fs::symlink_metadata(&initial).map(|meta| meta.ino()).ok(),
			Some(other_inode),
			"control: the other directory is not at the old path"
		);
		assert_eq!(
			fs::read_to_string(initial.join("keep.txt")).ok().as_deref(),
			Some("the caller's file\n"),
			"the failed add emptied the directory swapped in after it read the destination"
		);
		assert!(
			fs::symlink_metadata(&link).is_ok_and(|meta| meta.file_type().is_symlink()),
			"the failed add removed the link that was there"
		);
	}

	/// A failed add's `Drop` removes the registration before it lets go of
	/// the marker, so a reclaim waiting on that marker finds no
	/// registration to remove (a later add may reuse its name). The seam
	/// runs at the release itself, so the check does not depend on timing.
	#[test]
	fn drop_removes_the_registration_before_it_releases_the_marker() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let tree = trees.path().join("wt");
		let pending = PendingWorktree::begin(&tree, &repo.info().common_dir, &head, None).unwrap();
		fs::write(tree.join("partial"), "partial\n").unwrap();
		let seen = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
		let record = std::rc::Rc::clone(&seen);
		test_hooks::set_before_marker_release(move |admin| {
			record.borrow_mut().push(admin.exists());
		});
		drop(pending);
		test_hooks::clear();
		assert_eq!(
			*seen.borrow(),
			vec![false],
			"the marker was released while the registration was still there"
		);
	}

	/// Asserts that the registration the linked worktree `tree` names is
	/// whole and that git can use it: `gitdir`, `commondir` and `HEAD` there
	/// and not empty, and `git status` in the tree succeeds.
	fn assert_registration_whole(tree: &Path) {
		let pointer = fs::read_to_string(tree.join(".git")).unwrap();
		let admin = PathBuf::from(pointer.trim_end().strip_prefix("gitdir: ").unwrap());
		for file in ["gitdir", "commondir", "HEAD"] {
			let text = fs::read_to_string(admin.join(file))
				.unwrap_or_else(|err| panic!("{}: {err}", admin.join(file).display()));
			assert!(!text.trim().is_empty(), "the registration's {file} is empty");
		}
		git(tree, &["status", "--porcelain"]);
	}

	/// The add options of a plain detached add with no clone.
	fn plain_add() -> WorktreeAddOptions {
		WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Off,
			keep_changes: false,
			lock:         None,
		}
	}

	/// Stock `git worktree prune` removes at once a registration that has
	/// neither `locked` nor `gitdir` (git 2.54 and later start one in the
	/// background after a commit). The seam runs one where the add has made
	/// its registration's directory and not yet written `locked`, where
	/// git's own add, and one that makes its registration in place, would
	/// lose it. The add still finishes with its registration whole. The dead
	/// registration the prune removes there shows that it ran.
	#[test]
	fn a_git_prune_where_the_add_made_its_registration_dir_takes_nothing() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let common = repo.info().common_dir.clone();
		let dead = trees.path().join("dead");
		git(temp.path(), &["worktree", "add", "-q", "--detach", dead.to_str().unwrap(), "HEAD"]);
		fs::remove_dir_all(&dead).unwrap();
		let dead_registration = common.join("worktrees").join("dead");
		assert!(dead_registration.is_dir());
		let root = temp.path().to_path_buf();
		let pruned = std::rc::Rc::new(std::cell::Cell::new(0));
		let count = std::rc::Rc::clone(&pruned);
		test_hooks::set_registration_dir_made(move |_| {
			git(&root, &["worktree", "prune"]);
			count.set(count.get() + 1);
		});
		let tree = trees.path().join("wt");
		let added = repo.worktree_add(&tree, "HEAD", plain_add());
		test_hooks::clear();
		assert_eq!(pruned.get(), 1, "the seam ran no prune");
		assert!(!dead_registration.exists(), "control: the prune at the seam removed nothing");
		added.expect("the add, with a git worktree prune where it made its registration dir");
		assert_registration_whole(&tree);
	}

	/// Stock `git worktree prune` removes an empty `worktrees/` (git's
	/// `delete_worktrees_dir_if_empty`). The seam removes it right after the
	/// add found it there, where `fs::create_dir_all` answers `EEXIST`; the
	/// add makes it again and finishes with its registration whole.
	#[test]
	fn a_prune_that_removes_worktrees_after_the_add_found_it_takes_nothing() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let common = repo.info().common_dir.clone();
		fs::create_dir_all(common.join("worktrees")).unwrap();
		let seen = std::rc::Rc::new(std::cell::Cell::new(0));
		let count = std::rc::Rc::clone(&seen);
		test_hooks::set_worktrees_dir_seen(move |root| {
			if count.get() == 0 {
				fs::remove_dir(root).unwrap();
			}
			count.set(count.get() + 1);
		});
		let tree = trees.path().join("wt");
		let added = repo.worktree_add(&tree, "HEAD", plain_add());
		test_hooks::clear();
		assert!(seen.get() >= 1, "control: the add never found worktrees/ there");
		added.expect("the add, with worktrees/ removed after it found it");
		assert_registration_whole(&tree);
	}

	/// Where no rename replaces nothing (NFS, CIFS), the add makes its
	/// registration in place and locks it at once, as git's own add does,
	/// and leaves no staging behind.
	#[test]
	fn an_add_without_an_exclusive_rename_makes_its_registration_in_place() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let common = repo.info().common_dir.clone();
		let tree = trees.path().join("wt");
		test_hooks::set_exclusive_rename_unsupported();
		let added = repo.worktree_add(&tree, "HEAD", plain_add());
		test_hooks::clear();
		added.unwrap();
		assert_registration_whole(&tree);
		let staged: Vec<_> = fs::read_dir(&common)
			.unwrap()
			.filter_map(|entry| entry.ok()?.file_name().into_string().ok())
			.filter(|name| name.starts_with(STAGED_REGISTRATION))
			.collect();
		assert!(staged.is_empty(), "{staged:?}");
	}

	/// An add removes the staging an add killed before it moved it into
	/// `worktrees/` left, and nothing else: not a live add's, not one
	/// holding a file no add stages, not one no add named.
	#[cfg(unix)]
	#[test]
	fn an_add_removes_only_the_staging_a_dead_add_left() {
		let (_temp, repo) = fixture();
		let common = repo.info().common_dir.clone();
		let mut ended = Command::new("true").spawn().unwrap();
		let ended_pid = ended.id();
		ended.wait().unwrap();
		let staging = |name: String, files: &[&str]| {
			let dir = common.join(name);
			fs::create_dir(&dir).unwrap();
			for file in files {
				fs::write(dir.join(file), "x\n").unwrap();
			}
			dir
		};
		let dead = staging(format!("{STAGED_REGISTRATION}{ended_pid}-1-0"), &STAGED_FILES);
		let live = staging(format!("{STAGED_REGISTRATION}{}-1-0", std::process::id()), &["locked"]);
		let foreign = staging(format!("{STAGED_REGISTRATION}{ended_pid}-2-0"), &["locked", "notes"]);
		let unnamed = staging(format!("{STAGED_REGISTRATION}backup"), &["locked"]);
		let trees = tempfile::tempdir().unwrap();
		repo
			.worktree_add(&trees.path().join("wt"), "HEAD", plain_add())
			.unwrap();
		assert!(!dead.exists(), "a dead add's staging stayed");
		for kept in [&live, &foreign, &unnamed] {
			assert!(kept.is_dir(), "{} was removed", kept.display());
		}
	}

	/// The registration lock is not reentrant, and a failing `begin` drops
	/// its pending worktree while it holds it: the pending worktree's `Drop`
	/// removes the staging under that guard and returns, and the lock is
	/// free afterwards. A `Drop` that waited for the lock again would never
	/// return, and nextest's bound would name this test.
	#[test]
	fn a_begin_that_fails_under_the_registration_lock_returns_and_lets_it_go() {
		let (_temp, repo) = fixture();
		let common = repo.info().common_dir.clone();
		fs::write(common.join("worktrees"), "not a directory\n").unwrap();
		let trees = tempfile::tempdir().unwrap();
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let begun = PendingWorktree::begin(&trees.path().join("wt"), &common, &head, None);
		assert!(begun.is_err(), "begin made a registration in a `worktrees` that is a file");
		drop(omp_iso::worktree_registration::lock_worktree_registrations(&common).unwrap());
		let staged: Vec<_> = fs::read_dir(&common)
			.unwrap()
			.filter_map(|entry| entry.ok()?.file_name().into_string().ok())
			.filter(|name| name.starts_with(STAGED_REGISTRATION))
			.collect();
		assert!(staged.is_empty(), "{staged:?}");
	}

	/// A failed add's `Drop` deletes its registration under the registration
	/// lock: while another step holds it, the registration stays.
	#[test]
	fn drop_deletes_the_registration_under_the_registration_lock() {
		let (_temp, repo) = fixture();
		let common = repo.info().common_dir.clone();
		let trees = tempfile::tempdir().unwrap();
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let pending = PendingWorktree::begin(&trees.path().join("wt"), &common, &head, None).unwrap();
		let admin = pending.admin.clone();
		while_waiting_for_the_registration_lock(
			&common,
			move || drop(pending),
			|| {
				assert!(
					admin.join("gitdir").is_file(),
					"Drop deleted the registration under a held lock"
				);
			},
		);
		assert_eq!(registrations(&common), Vec::<String>::new(), "Drop left the registration");
	}

	/// The reclaim of an abandoned add takes its registration out of
	/// `worktrees/` under the registration lock: while another step holds
	/// it, the registration stays.
	#[cfg(unix)]
	#[test]
	fn reclaim_takes_the_registration_under_the_registration_lock() {
		let (_temp, repo) = fixture();
		let common = repo.info().common_dir.clone();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let admin = abandoned_add(&repo, &tree, None);
		fs::remove_dir_all(&tree).unwrap();
		let root = repo.root().to_path_buf();
		let waiting_admin = admin.clone();
		while_waiting_for_the_registration_lock(
			&common,
			move || {
				let notes = GitRepo::require(&root)
					.unwrap()
					.worktree_reclaim_abandoned(&tree)
					.unwrap();
				assert_eq!(notes.len(), 1, "{notes:?}");
			},
			|| {
				assert!(
					waiting_admin.join("gitdir").is_file(),
					"the reclaim took the registration under a held lock"
				);
			},
		);
		assert!(!admin.exists(), "the reclaim left the registration");
	}

	/// git only warns when it cannot remove its lock at the end of an add;
	/// the finished worktree stays.
	#[cfg(unix)]
	#[test]
	fn finish_keeps_the_worktree_when_it_cannot_remove_the_lock() {
		use std::os::unix::fs::PermissionsExt;
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = trees.path().join("wt");
		let mut pending =
			PendingWorktree::begin(&tree, &repo.info().common_dir, "ref: refs/heads/side", None)
				.unwrap();
		pending.link().unwrap();
		fs::write(tree.join("work"), "done\n").unwrap();
		// `locked` as a directory holding a file in a read-only directory
		// cannot be removed by anyone but root.
		let locked = pending.admin.join("locked");
		fs::remove_file(&locked).unwrap();
		let read_only = locked.join("ro");
		fs::create_dir_all(&read_only).unwrap();
		fs::write(read_only.join("f"), "").unwrap();
		fs::set_permissions(&read_only, fs::Permissions::from_mode(0o500)).unwrap();
		if fs::write(read_only.join("probe"), "").is_ok() {
			fs::set_permissions(&read_only, fs::Permissions::from_mode(0o700)).unwrap();
			eprintln!("SKIP: running as root, where nothing makes the lock impossible to remove");
			return;
		}
		let admin = pending.admin.clone();
		let _ = pending.finish(None);
		drop(pending);
		fs::set_permissions(&read_only, fs::Permissions::from_mode(0o700)).unwrap();
		assert!(tree.join("work").is_file(), "the finished worktree was removed");
		assert!(admin.join("gitdir").is_file(), "the finished worktree's registration was removed");
		assert!(!admin.join(ADD_IN_PROGRESS).exists(), "the marker outlived the lock's failure");
	}

	/// `omp worktree clear` keeps a locked registration whose tree is out of
	/// reach, as `git worktree prune` does, so a clear while an add writes its
	/// tree keeps the add's registration: it is locked before its `gitdir`
	/// names a `.git` that does not exist yet.
	#[test]
	fn worktree_prune_keeps_a_locked_entry_and_an_add_in_progress() {
		let (_temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let head = git(repo.root(), &["rev-parse", "HEAD"]);
		let adding = trees.path().join("adding");
		let pending = PendingWorktree::begin(&adding, &repo.info().common_dir, &head, None).unwrap();
		let gone = trees.path().join("gone");
		let locked = abandoned_add(&repo, &gone, Some("on a disk that is not mounted"));
		fs::remove_dir_all(&gone).unwrap();
		repo.worktree_prune().unwrap();
		assert!(pending.admin.join("gitdir").is_file(), "a clear removed a live add's registration");
		assert!(locked.join("gitdir").is_file(), "a clear removed a locked registration");
	}

	#[test]
	fn mutate_stage_commit_amend_and_empty() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("a"), "changed\n").unwrap();
		fs::write(temp.path().join("new"), "new\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "M  a\n?? new");
		let first = repo
			.commit_create("change", &CommitOptions {
				author: Some(CommitAuthor {
					name:  "Other".into(),
					email: "other@example.com".into(),
					date:  Some("2020-01-02T03:04:05Z".into()),
				}),
				..Default::default()
			})
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), first);
		assert_eq!(
			git(temp.path(), &["show", "-s", "--format=%an <%ae>", "HEAD"]),
			"Other <other@example.com>"
		);
		assert!(
			repo
				.commit_create("empty", &CommitOptions::default())
				.is_err()
		);
		fs::write(temp.path().join("a"), "amended\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let amended = repo
			.commit_create("amended", &CommitOptions { amend: true, ..Default::default() })
			.unwrap();
		assert_ne!(first, amended);
		assert_eq!(git(temp.path(), &["rev-list", "--count", "HEAD"]), "2");
		repo.stage_files(&[]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "A  new");
		repo.unstage(&[]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "?? new");
	}

	/// Build `<git_dir>/alt-index` from HEAD plus a changed `a`, leaving the
	/// repository's own index untouched.
	fn alternate_index(temp: &TempDir) -> PathBuf {
		let alt = temp.path().join(".git").join("alt-index");
		let alt_str = alt.to_str().unwrap();
		let blob = {
			fs::write(temp.path().join("a.tmp"), "alt\n").unwrap();
			let id = git(temp.path(), &["hash-object", "-w", "a.tmp"]);
			fs::remove_file(temp.path().join("a.tmp")).unwrap();
			id
		};
		let run = |args: &[&str]| {
			let output = Command::new("git")
				.arg("-C")
				.arg(temp.path())
				.args(args)
				.env("GIT_INDEX_FILE", alt_str)
				.output()
				.unwrap();
			assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
		};
		run(&["read-tree", "HEAD"]);
		run(&["update-index", "--cacheinfo", &format!("100644,{blob},a")]);
		alt
	}

	#[test]
	fn commit_from_alternate_index_leaves_real_index_untouched() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("b"), "staged\n").unwrap();
		git(temp.path(), &["add", "b"]);
		let real_index = temp.path().join(".git").join("index");
		let before = fs::read(&real_index).unwrap();
		let alt = alternate_index(&temp);
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		let id = repo
			.commit_create("alt", &CommitOptions {
				index_path: Some(alt),
				expected_head: Some(head),
				..Default::default()
			})
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), id);
		assert_eq!(git(temp.path(), &["show", "HEAD:a"]), "alt");
		assert_eq!(git(temp.path(), &["show", "HEAD:b"]), "two");
		assert_eq!(fs::read(&real_index).unwrap(), before);
		let missing = repo.commit_create("missing", &CommitOptions {
			index_path: Some(temp.path().join(".git").join("nope")),
			allow_empty: true,
			..Default::default()
		});
		assert!(missing.is_err());
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), id);
	}

	#[test]
	fn commit_expected_head_mismatch_is_head_moved() {
		let (temp, repo) = fixture();
		let base = git(temp.path(), &["rev-parse", "HEAD"]);
		git(temp.path(), &["commit", "-q", "--allow-empty", "-m", "moved"]);
		let moved = git(temp.path(), &["rev-parse", "HEAD"]);
		let alt = alternate_index(&temp);
		for amend in [false, true] {
			let err = repo
				.commit_create("stale", &CommitOptions {
					index_path: Some(alt.clone()),
					expected_head: Some(base.clone()),
					amend,
					..Default::default()
				})
				.unwrap_err();
			assert_eq!(err.kind(), "HeadMoved");
			assert!(matches!(&err, Error::HeadMoved { expected, actual }
				if *expected == base && actual.as_deref() == Some(moved.as_str())));
			assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), moved);
		}
	}

	#[cfg(unix)]
	#[test]
	fn commit_hooks_see_alternate_index() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let hook = temp.path().join(".git").join("hooks").join("pre-commit");
		fs::create_dir_all(hook.parent().unwrap()).unwrap();
		let seen = temp.path().join(".git").join("seen-index");
		fs::write(
			&hook,
			format!("#!/bin/sh\nprintf %s \"$GIT_INDEX_FILE\" > '{}'\n", seen.display()),
		)
		.unwrap();
		fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
		let alt = alternate_index(&temp);
		repo
			.commit_create("hooked", &CommitOptions {
				index_path: Some(alt.clone()),
				..Default::default()
			})
			.unwrap();
		assert_eq!(fs::read_to_string(&seen).unwrap(), alt.to_str().unwrap());
	}

	#[cfg(unix)]
	#[test]
	fn commit_no_verify_skips_rejecting_hooks() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let hooks = temp.path().join(".git").join("hooks");
		fs::create_dir_all(&hooks).unwrap();
		for name in ["pre-commit", "commit-msg"] {
			let hook = hooks.join(name);
			fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
			fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
		}
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		let options = CommitOptions { allow_empty: true, ..Default::default() };
		repo.commit_create("verified", &options).unwrap_err();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
		let id = repo
			.commit_create("unverified", &CommitOptions { no_verify: true, ..options })
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), id);
	}

	#[cfg(unix)]
	fn install_hook(temp: &TempDir, name: &str, body: &str) {
		let hooks = temp.path().join(".git").join("hooks");
		fs::create_dir_all(&hooks).unwrap();
		write_hook(&hooks.join(name), body, true);
	}

	#[cfg(unix)]
	fn session(id: &str) -> CommitHookSession {
		CommitHookSession {
			session_id:   id.into(),
			session_file: "/tmp/sess.jsonl".into(),
			tool_call_id: "call".into(),
		}
	}

	/// With a hook session, `prepare-commit-msg` runs after `pre-commit` and
	/// before `commit-msg` with `<file> message`, its edit reaches the commit
	/// and `.git/COMMIT_EDITMSG`, and `--no-verify` skips the other two but not
	/// this one, as under `git commit -m`.
	#[cfg(unix)]
	#[test]
	fn session_commit_runs_prepare_commit_msg_like_git_commit() {
		let (temp, repo) = fixture();
		let log = temp.path().join(".git").join("order");
		let editmsg = temp.path().join(".git").join("COMMIT_EDITMSG");
		install_hook(&temp, "pre-commit", &format!("echo pre-commit >> '{}'", log.display()));
		install_hook(
			&temp,
			"commit-msg",
			&format!(
				"echo \"commit-msg $(grep -c Trailer '{}')\" >> '{}'\nprintf 'X: y' >> \"$1\"",
				editmsg.display(),
				log.display()
			),
		);
		install_hook(
			&temp,
			"prepare-commit-msg",
			&format!(
				"echo \"prepare-commit-msg $2\" >> '{}'\nprintf 'Trailer: yes\\n' >> \"$1\"",
				log.display()
			),
		);
		let options = CommitOptions {
			allow_empty: true,
			hook_session: Some(session("s")),
			..Default::default()
		};
		repo.commit_create("subject\n\n", &options).unwrap();
		assert_eq!(
			fs::read_to_string(&log).unwrap(),
			"pre-commit\nprepare-commit-msg message\ncommit-msg 1\n"
		);
		assert_eq!(git(temp.path(), &["log", "-1", "--format=%B"]), "subject\n\nTrailer: yes\nX: y");
		assert_eq!(fs::read_to_string(&editmsg).unwrap(), "subject\n\nTrailer: yes\nX: y\n");

		fs::remove_file(&log).unwrap();
		repo
			.commit_create("again\n\n", &CommitOptions { no_verify: true, ..options })
			.unwrap();
		assert_eq!(fs::read_to_string(&log).unwrap(), "prepare-commit-msg message\n");
	}

	/// Callers without a hook session keep the base behaviour: no
	/// `prepare-commit-msg`, the message untouched.
	#[cfg(unix)]
	#[test]
	fn commit_without_hook_session_skips_prepare_commit_msg() {
		let (temp, repo) = fixture();
		install_hook(&temp, "prepare-commit-msg", "exit 1");
		repo
			.commit_create("plain", &CommitOptions { allow_empty: true, ..Default::default() })
			.unwrap();
		assert_eq!(git(temp.path(), &["log", "-1", "--format=%B"]), "plain");
	}

	#[cfg(unix)]
	#[test]
	fn rejecting_prepare_commit_msg_aborts_the_session_commit() {
		let (temp, repo) = fixture();
		install_hook(&temp, "prepare-commit-msg", "exit 1");
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		repo
			.commit_create("rejected", &CommitOptions {
				allow_empty: true,
				hook_session: Some(session("s")),
				..Default::default()
			})
			.unwrap_err();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
	}

	/// A trailer stamper keyed on `GIT_EDITOR=:` and `PI_SESSION_ID` gets its
	/// trailer into the committed message.
	#[cfg(unix)]
	#[test]
	fn session_commit_gets_trailer_from_editor_keyed_hook() {
		let (temp, repo) = fixture();
		install_hook(
			&temp,
			"prepare-commit-msg",
			"[ \"$GIT_EDITOR\" = : ] && [ -n \"$PI_SESSION_ID\" ] && printf '\\nAgent-Session: x\\n' \
			 >> \"$1\"\nexit 0",
		);
		repo
			.commit_create("subject\n", &CommitOptions {
				allow_empty: true,
				hook_session: Some(session("s")),
				..Default::default()
			})
			.unwrap();
		assert_eq!(git(temp.path(), &["log", "-1", "--format=%B"]), "subject\n\nAgent-Session: x");
	}

	/// A hook that leaves the message without its final newline still yields
	/// a commit object ending in one, as git writes it.
	#[cfg(unix)]
	#[test]
	fn session_commit_ends_hook_edited_message_with_newline() {
		let (temp, repo) = fixture();
		install_hook(&temp, "prepare-commit-msg", "printf 'rewritten' > \"$1\"");
		repo
			.commit_create("subject\n", &CommitOptions {
				allow_empty: true,
				hook_session: Some(session("s")),
				..Default::default()
			})
			.unwrap();
		let raw = Command::new("git")
			.arg("-C")
			.arg(temp.path())
			.args(["cat-file", "commit", "HEAD"])
			.output()
			.unwrap()
			.stdout;
		assert!(raw.ends_with(b"rewritten\n"), "commit object: {:?}", String::from_utf8_lossy(&raw));
	}

	#[cfg(unix)]
	#[test]
	fn session_commit_refuses_message_emptied_by_hook() {
		let (temp, repo) = fixture();
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		for body in [": > \"$1\"", "printf ' \\t\\r\\n\\n' > \"$1\""] {
			install_hook(&temp, "prepare-commit-msg", body);
			let err = repo
				.commit_create("subject", &CommitOptions {
					allow_empty: true,
					hook_session: Some(session("s")),
					..Default::default()
				})
				.unwrap_err();
			assert!(
				err.to_string()
					.contains("Aborting commit due to empty commit message.")
			);
			assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
		}
	}

	/// A hook session reaches every commit hook with `GIT_EDITOR=:` and the
	/// agent markers. The parent's own values differ: the test re-runs itself
	/// with `parent` in all three, so it fails without the overlay whatever
	/// environment the runner has.
	#[cfg(unix)]
	#[test]
	fn commit_hooks_see_hook_session_env() {
		const TEST: &str = "git::mutate::tests::commit_hooks_see_hook_session_env";
		if std::env::var_os("OMP_VCS_HOOK_ENV_CHILD").is_none() {
			let output = Command::new(std::env::current_exe().unwrap())
				.args(crate::test_common::KEEP_ENV)
				.args(["--exact", TEST])
				.env("OMP_VCS_HOOK_ENV_CHILD", "1")
				.env("OMPCODE", "parent")
				.env("CLAUDECODE", "parent")
				.env("GIT_EDITOR", "parent")
				.output()
				.unwrap();
			let stdout = String::from_utf8_lossy(&output.stdout);
			// A renamed test would run nothing and pass.
			assert!(
				output.status.success() && stdout.contains(" 1 passed;"),
				"{stdout}{}",
				String::from_utf8_lossy(&output.stderr)
			);
			return;
		}
		let (temp, repo) = fixture();
		let log = temp.path().join(".git").join("env");
		let names = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"];
		for name in names {
			install_hook(
				&temp,
				name,
				&format!(
					"echo \"{name} $PI_SESSION_ID $GIT_EDITOR $OMPCODE $CLAUDECODE\" >> '{}'",
					log.display()
				),
			);
		}
		repo
			.commit_create("hooked", &CommitOptions {
				allow_empty: true,
				hook_session: Some(session("sess")),
				..Default::default()
			})
			.unwrap();
		let expected: String = names
			.iter()
			.flat_map(|name| [*name, " sess : 1 1\n"])
			.collect();
		assert_eq!(fs::read_to_string(&log).unwrap(), expected);
	}

	/// Compare native and helper hook environments with an unset, relative, or
	/// non-UTF-8 `GIT_EXEC_PATH`. The PATH entry must work even after the hook
	/// changes directories, and the exported bytes must stay intact.
	///
	/// The native side runs the `git` in git's exec directory: a wrapper
	/// script that comes first on `PATH` can change the `PATH` that git, and
	/// so its hooks, get.
	#[cfg(unix)]
	#[test]
	fn commit_hooks_see_git_exec_path_like_git_commit() {
		use std::os::unix::ffi::OsStrExt;
		const TEST: &str = "git::mutate::tests::commit_hooks_see_git_exec_path_like_git_commit";
		const NATIVE_GIT: &str = "OMP_VCS_HOOK_EXEC_PATH_NATIVE_GIT";
		if std::env::var_os("OMP_VCS_HOOK_EXEC_PATH_CHILD").is_none() {
			let exec_dir = Command::new("git")
				.arg("--exec-path")
				.env_remove("GIT_EXEC_PATH")
				.output()
				.unwrap();
			assert!(exec_dir.status.success(), "{exec_dir:?}");
			let native_git =
				Path::new(std::str::from_utf8(&exec_dir.stdout).unwrap().trim_end()).join("git");
			let relative = OsStr::new("relative-git-exec");
			let non_utf8 = OsStr::from_bytes(b"/tmp/git-exec-\xff");
			for exec_path in [None, Some(relative), Some(non_utf8)] {
				let mut command = Command::new(std::env::current_exe().unwrap());
				command
					.args(crate::test_common::KEEP_ENV)
					.args(["--exact", TEST])
					.env("OMP_VCS_HOOK_EXEC_PATH_CHILD", "1")
					.env(NATIVE_GIT, &native_git)
					.env_remove("GIT_EXEC_PATH");
				if let Some(exec_path) = exec_path {
					command.env("GIT_EXEC_PATH", exec_path);
				}
				let output = command.output().unwrap();
				let stdout = String::from_utf8_lossy(&output.stdout);
				// A renamed test would run nothing and pass.
				assert!(
					output.status.success() && stdout.contains(" 1 passed;"),
					"GIT_EXEC_PATH={exec_path:?}: {stdout}{}",
					String::from_utf8_lossy(&output.stderr)
				);
			}
			return;
		}
		let (temp, _) = fixture();
		// Git can spell a symlinked temp root (such as /var on macOS)
		// differently.
		let root = fs::canonicalize(temp.path()).unwrap();
		let repo = GitRepo::require(&root).unwrap();
		let log = temp.path().join(".git").join("env");
		install_hook(
			&temp,
			"pre-commit",
			&format!(
				"printf '%s\\n%s\\n' \"${{GIT_EXEC_PATH-unset}}\" \"$PATH\" > '{}'",
				log.display()
			),
		);
		let native_git = std::env::var_os(NATIVE_GIT).unwrap();
		let status = Command::new(native_git)
			.arg("-C")
			.arg(&root)
			.args(["commit", "-q", "--allow-empty", "-m", "native"])
			.status()
			.unwrap();
		assert!(status.success(), "native commit: {status}");
		let native = fs::read(&log).unwrap();
		assert!(!native.starts_with(b"unset\n"), "{}", String::from_utf8_lossy(&native));
		let alt = alternate_index(&temp);
		repo
			.commit_create("helper", &CommitOptions {
				allow_empty: true,
				index_path: Some(alt),
				..Default::default()
			})
			.unwrap();
		assert_eq!(fs::read(&log).unwrap(), native);
	}

	/// A `git` for the front of a child's `PATH`. Before a command with an
	/// argument in `$OMP_VCS_SLOW_GIT_ARGS`, it sleeps past the render
	/// deadline, as git can on a loaded host. Then it runs the first program
	/// named `git` on `$OMP_VCS_SLOW_GIT_PATH`, the `PATH` it was put in front
	/// of. It is one process from start to end, so a runner that kills it at
	/// a deadline leaves nothing behind.
	///
	/// For a slow command it also appends the arguments to
	/// `$OMP_VCS_SLOW_GIT_LOG`, if set. While the file that
	/// `$OMP_VCS_SLOW_GIT_KILL` names exists, a slow command kills itself with
	/// `SIGKILL` after its sleep, as the host can kill a git.
	#[cfg(unix)]
	const SLOW_GIT: &str = r#"#!/usr/bin/env perl
use strict;
use warnings;

my %slow = map { $_ => 1 } split ' ', ($ENV{OMP_VCS_SLOW_GIT_ARGS} // '');
if (grep { $slow{$_} } @ARGV) {
	if (defined(my $log = $ENV{OMP_VCS_SLOW_GIT_LOG})) {
		open(my $fh, '>>', $log) or die "slow git: $log: $!\n";
		print $fh "@ARGV\n";
		close($fh) or die "slow git: $log: $!\n";
	}
	select(undef, undef, undef, $ENV{OMP_VCS_SLOW_GIT_SECONDS});
	my $kill = $ENV{OMP_VCS_SLOW_GIT_KILL};
	kill('KILL', $$) if defined($kill) && -e $kill;
}
for my $dir (split /:/, $ENV{OMP_VCS_SLOW_GIT_PATH}, -1) {
	my $git = ($dir eq '' ? '.' : $dir) . '/git';
	next unless -f $git && -x _;
	exec { $git } 'git', @ARGV;
	die "slow git: $git: $!\n";
}
die "slow git: no git on $ENV{OMP_VCS_SLOW_GIT_PATH}\n";
"#;

	/// Runs the test `test` again in a child with `env`, and with [`SLOW_GIT`],
	/// written into `dir`, first on `PATH` and slow for the git arguments in
	/// `slow_args`. Fails unless the child runs that test and it passes.
	///
	/// The shim looks git up on this process's `PATH`, led by a directory
	/// whose `git` is a file but no program: a lookup that takes the first
	/// file named `git` fails every test that uses the shim.
	#[cfg(unix)]
	fn run_with_slow_git(test: &str, dir: &Path, slow_args: &str, env: &[(&str, &OsStr)]) {
		let path = std::env::var_os("PATH").unwrap();
		let not_git = dir.join("not-git");
		fs::create_dir(&not_git).unwrap();
		fs::write(not_git.join("git"), "not a program\n").unwrap();
		let mut lookup = vec![not_git];
		lookup.extend(std::env::split_paths(&path));
		let bin = dir.join("slow-bin");
		fs::create_dir(&bin).unwrap();
		crate::testprog::write(&bin.join("git"), SLOW_GIT);
		let mut paths = vec![bin];
		paths.extend(std::env::split_paths(&path));
		let output = Command::new(std::env::current_exe().unwrap())
			.args(["--exact", test])
			.env("PATH", std::env::join_paths(paths).unwrap())
			.env("OMP_VCS_SLOW_GIT_PATH", std::env::join_paths(lookup).unwrap())
			.env("OMP_VCS_SLOW_GIT_ARGS", slow_args)
			.env("OMP_VCS_SLOW_GIT_SECONDS", (crate::git::SYNC_TIMEOUT.as_secs() + 1).to_string())
			.env_remove("GIT_EXEC_PATH")
			.envs(env.iter().copied())
			.output()
			.unwrap();
		let stdout = String::from_utf8_lossy(&output.stdout);
		// A renamed test would run nothing and pass.
		assert!(
			output.status.success() && stdout.contains(" 1 passed;"),
			"{stdout}{}",
			String::from_utf8_lossy(&output.stderr)
		);
	}

	/// [`SLOW_GIT`] leaves no process behind when a runner kills it at its
	/// deadline, as a shell that ran `sleep` would.
	#[cfg(target_os = "linux")]
	#[test]
	fn slow_git_leaves_no_process_when_killed() {
		use std::os::unix::ffi::OsStrExt;
		const TEST: &str = "git::mutate::tests::slow_git_leaves_no_process_when_killed";
		const CHILD: &str = "OMP_VCS_SLOW_GIT_KILLED_CHILD";
		let temp = tempfile::tempdir().unwrap();
		if std::env::var_os(CHILD).is_some() {
			let args = ["version".to_owned()];
			// Long enough for the shim to start on a loaded host: a shim killed
			// before it sleeps leaves nothing behind whatever it is.
			let out =
				super::super::cli::run_sync(temp.path(), &args, std::time::Duration::from_secs(20));
			assert!(matches!(out, Err(Error::CliTimeout { .. })), "{out:?}");
			let log = std::env::var_os("OMP_VCS_SLOW_GIT_LOG").unwrap();
			let slow = fs::read_to_string(&log).unwrap_or_default();
			assert!(slow.contains("version"), "the shim was killed before it slept: {slow:?}");
			// What the shim starts gets this process's PATH, which names a
			// directory that only this run has.
			let mut entry = b"PATH=".to_vec();
			entry.extend_from_slice(std::env::var_os("PATH").unwrap().as_bytes());
			let this = std::process::id().to_string();
			let left: Vec<String> = fs::read_dir("/proc")
				.unwrap()
				.filter_map(|proc| proc.ok()?.file_name().into_string().ok())
				.filter(|pid| pid.bytes().all(|b| b.is_ascii_digit()) && *pid != this)
				.filter(|pid| {
					fs::read(format!("/proc/{pid}/environ"))
						.is_ok_and(|env| env.split(|&b| b == 0).any(|var| var == entry))
				})
				.collect();
			assert!(left.is_empty(), "processes of the killed git still run: {left:?}");
			return;
		}
		// Long enough that a process the shim left behind still runs when the
		// child looks.
		let log = temp.path().join("slow.log");
		run_with_slow_git(TEST, temp.path(), "version", &[
			(CHILD, OsStr::new("1")),
			("OMP_VCS_SLOW_GIT_SECONDS", OsStr::new("120")),
			("OMP_VCS_SLOW_GIT_LOG", log.as_os_str()),
		]);
	}

	/// The `git --exec-path` probe for commit hooks waits for a git that is
	/// slower than the render deadline, and keeps only a directory that git
	/// reported. First each git is killed by a signal after its sleep, as a
	/// deadline or the host can kill it: the later hooks of that commit do not
	/// ask again, and commits that wait for a probe take its failure. Then git
	/// answers: commits that ask after the failure ask again, and commits that
	/// ask at once share one probe.
	#[cfg(unix)]
	#[test]
	fn git_exec_path_waits_for_slow_git_and_keeps_no_failed_probe() {
		const TEST: &str =
			"git::mutate::tests::git_exec_path_waits_for_slow_git_and_keeps_no_failed_probe";
		const EXPECTED: &str = "OMP_VCS_EXEC_PATH_EXPECTED";
		const LOG: &str = "OMP_VCS_SLOW_GIT_LOG";
		const KILL: &str = "OMP_VCS_SLOW_GIT_KILL";
		let temp = tempfile::tempdir().unwrap();
		if let Some(expected) = std::env::var_os(EXPECTED) {
			let log = PathBuf::from(std::env::var_os(LOG).unwrap());
			let kill = PathBuf::from(std::env::var_os(KILL).unwrap());
			let probes = || fs::read_to_string(&log).map_or(0, |text| text.lines().count());
			// Four commits that ask at once, each with its own record: what each
			// got, and whether it recorded a failure.
			let commits_at_once = || -> Vec<(Option<OsString>, bool)> {
				let commits = 4;
				let start = std::sync::Barrier::new(commits);
				std::thread::scope(|scope| {
					let asks: Vec<_> = (0..commits)
						.map(|_| {
							scope.spawn(|| {
								start.wait();
								let failed = Cell::new(false);
								let answer = git_exec_path(temp.path(), &failed);
								(answer, failed.get())
							})
						})
						.collect();
					asks.into_iter().map(|ask| ask.join().unwrap()).collect()
				})
			};
			fs::write(&kill, "").unwrap();
			let killed = Cell::new(false);
			assert_eq!(git_exec_path(temp.path(), &killed), None);
			assert_eq!(probes(), 1);
			assert!(killed.get(), "the failed probe was not recorded for its commit");
			assert_eq!(git_exec_path(temp.path(), &killed), None);
			assert_eq!(probes(), 1, "a commit asked again after its probe failed");
			// The killed git sleeps past the render deadline first, so the
			// other commits ask while its probe runs.
			let answers = commits_at_once();
			assert_eq!(
				probes(),
				2,
				"commits that waited for a failed probe started their own: {answers:?}"
			);
			assert!(answers.iter().all(|answer| *answer == (None, true)), "{answers:?}");
			fs::remove_file(&kill).unwrap();
			let answers = commits_at_once();
			assert!(
				answers
					.iter()
					.all(|(answer, failed)| answer.as_ref() == Some(&expected) && !failed),
				"a failed probe was kept, or the slow probe ran out of time: {answers:?}"
			);
			assert_eq!(probes(), 3, "the commits that asked at once did not share one probe");
			assert_eq!(git_exec_path(temp.path(), &killed), Some(expected));
			return;
		}
		let expected = Command::new("git")
			.arg("--exec-path")
			.env_remove("GIT_EXEC_PATH")
			.output()
			.unwrap();
		assert!(expected.status.success(), "{expected:?}");
		let expected = String::from_utf8(expected.stdout).unwrap();
		// A new process, as the answer is kept for the process.
		run_with_slow_git(TEST, temp.path(), "--exec-path", &[
			(EXPECTED, OsStr::new(expected.trim_end())),
			(LOG, temp.path().join("probes").as_os_str()),
			(KILL, temp.path().join("kill").as_os_str()),
		]);
	}

	thread_local! {
		/// Runs once on this thread in `git_exec_path`, after the caller
		/// joined the running probe and before it waits for the answer.
		static AFTER_PROBE_JOINED: Cell<Option<Box<dyn FnOnce()>>> = const { Cell::new(None) };
	}

	/// A seam for the row below: `git_exec_path` calls it after a caller
	/// joined the running probe, before it waits for the probe's answer.
	pub(super) fn after_probe_joined() {
		if let Some(hook) = AFTER_PROBE_JOINED.take() {
			hook();
		}
	}

	/// A commit that waits for a `git --exec-path` probe takes the answer of
	/// that probe, though a later commit starts another probe before it wakes.
	/// The first probe's git is killed after its sleep. A seam holds the
	/// waiter after it joined that probe until the thread that ran the probe
	/// has asked again, as a new commit, and started a second probe, which is
	/// as slow as the first and which git answers. The waiter then returns the
	/// first probe's failure while the second probe still runs.
	#[cfg(unix)]
	#[test]
	fn git_exec_path_waiter_takes_the_probe_it_waited_for() {
		const TEST: &str = "git::mutate::tests::git_exec_path_waiter_takes_the_probe_it_waited_for";
		const EXPECTED: &str = "OMP_VCS_EXEC_PATH_EXPECTED";
		const LOG: &str = "OMP_VCS_SLOW_GIT_LOG";
		const KILL: &str = "OMP_VCS_SLOW_GIT_KILL";
		let temp = tempfile::tempdir().unwrap();
		if let Some(expected) = std::env::var_os(EXPECTED) {
			let log = PathBuf::from(std::env::var_os(LOG).unwrap());
			let kill = PathBuf::from(std::env::var_os(KILL).unwrap());
			let probes = || fs::read_to_string(&log).map_or(0, |text| text.lines().count());
			// Waits until `count` probes have started; each then sleeps.
			let started = |count: usize| {
				let deadline = std::time::Instant::now() + std::time::Duration::from_mins(2);
				while probes() < count {
					assert!(std::time::Instant::now() < deadline, "probe {count} did not start");
					std::thread::sleep(std::time::Duration::from_millis(20));
				}
			};
			let ask = || {
				let failed = Cell::new(false);
				let answer = git_exec_path(temp.path(), &failed);
				(answer, failed.get())
			};
			fs::write(&kill, "").unwrap();
			let (failure, retry, waited, second_running) = std::thread::scope(|scope| {
				// In the scope, so that a panic here lets the held waiter go.
				let (joined_tx, joined) = std::sync::mpsc::channel();
				let (release, released) = std::sync::mpsc::channel::<()>();
				let first = scope.spawn(|| (ask(), ask()));
				started(1);
				let waiter = scope.spawn(move || {
					AFTER_PROBE_JOINED.set(Some(Box::new(move || {
						joined_tx.send(()).unwrap();
						released.recv().unwrap();
					})));
					ask()
				});
				joined
					.recv_timeout(std::time::Duration::from_mins(2))
					.expect("the waiter did not join the running probe");
				assert_eq!(probes(), 1, "the waiter joined a later probe");
				// The thread of the first probe asks again, and comes first.
				started(2);
				fs::remove_file(&kill).unwrap();
				release.send(()).unwrap();
				let waited = waiter.join().unwrap();
				let second_running = !first.is_finished();
				let (failure, retry) = first.join().unwrap();
				(failure, retry, waited, second_running)
			});
			assert_eq!(failure, (None, true));
			assert_eq!(waited, (None, true), "the waiter took the answer of a later probe");
			assert!(second_running, "the waiter waited for the second probe");
			assert_eq!(retry, (Some(expected), false));
			assert_eq!(probes(), 2);
			return;
		}
		let expected = Command::new("git")
			.arg("--exec-path")
			.env_remove("GIT_EXEC_PATH")
			.output()
			.unwrap();
		assert!(expected.status.success(), "{expected:?}");
		let expected = String::from_utf8(expected.stdout).unwrap();
		// A new process, as the answer is kept for the process.
		run_with_slow_git(TEST, temp.path(), "--exec-path", &[
			(EXPECTED, OsStr::new(expected.trim_end())),
			(LOG, temp.path().join("probes").as_os_str()),
			(KILL, temp.path().join("kill").as_os_str()),
		]);
	}

	/// A reftable repository with `a` at `one\n` in its commit `base`, and at
	/// `one\ntwo\n` in the worktree, and that commit's id. `None` when git
	/// cannot make a reftable repository.
	#[cfg(unix)]
	fn reftable_fixture() -> Option<(TempDir, String)> {
		let temp = tempfile::tempdir().unwrap();
		let root = temp.path();
		let init = Command::new("git")
			.args(["init", "-q", "-b", "main", "--ref-format=reftable"])
			.current_dir(root)
			.output()
			.unwrap();
		if !init.status.success() && String::from_utf8_lossy(&init.stderr).contains("ref-format") {
			eprintln!("skipping reftable coverage: git does not support --ref-format");
			return None;
		}
		assert!(init.status.success(), "git init: {}", String::from_utf8_lossy(&init.stderr));
		git(root, &["config", "user.name", "Test"]);
		git(root, &["config", "user.email", "test@example.com"]);
		git(root, &["config", "core.autocrlf", "false"]);
		// A global `core.hooksPath` would move the hooks these tests install.
		git(root, &["config", "core.hooksPath", ".git/hooks"]);
		fs::write(root.join("a"), "one\n").unwrap();
		git(root, &["add", "a"]);
		git(root, &["commit", "-qm", "base"]);
		fs::write(root.join("a"), "one\ntwo\n").unwrap();
		let head = git(root, &["rev-parse", "HEAD"]);
		Some((temp, head))
	}

	/// A commit, a publish of selected changes and a diff on a reftable
	/// repository read refs through git. When a read takes longer than the
	/// render deadline, as it can on a loaded host, they wait for it. So does
	/// the read that tells why a commit lost its swap of HEAD. A render still
	/// gives up.
	#[cfg(unix)]
	#[test]
	fn reftable_commit_publish_and_diff_outlast_the_render_deadline() {
		const TEST: &str =
			"git::mutate::tests::reftable_commit_publish_and_diff_outlast_the_render_deadline";
		const ROOT: &str = "OMP_VCS_SLOW_REFS_ROOT";
		const HEAD: &str = "OMP_VCS_SLOW_REFS_HEAD";
		if let (Some(root), Ok(head)) = (std::env::var_os(ROOT), std::env::var(HEAD)) {
			let root = Path::new(&root);
			let repo = GitRepo::require(root).unwrap();
			assert!(repo.is_reftable());
			// The control: a slow read outlasts the render deadline.
			let render = repo.head();
			assert!(matches!(render, Err(Error::CliTimeout { .. })), "{render:?}");
			let vcs = crate::Repo::Git(std::sync::Arc::new(GitRepo::require(root).unwrap()));
			let diff = vcs.uncommitted_diff(&[]).expect("uncommitted diff");
			assert!(diff.contains("\n+two\n"), "{diff}");
			assert_eq!(repo.merge_base("HEAD", "main").expect("merge-base"), Some(head.clone()));
			let commit = repo
				.commit_create("slow refs", &CommitOptions {
					allow_empty: true,
					expected_head: Some(head),
					no_verify: true,
					..Default::default()
				})
				.expect("commit");
			// A publish of selected changes, as `commitSelection` makes it: a
			// private index seeded from the HEAD that the draft saw, the
			// selection applied to it, and a commit that reconciles hooks.
			// The selection is not the worktree's change.
			let index = root.join(".git").join("selection.index");
			let selection = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n one\n+picked\n";
			repo
				.read_tree_keeping_sparse(&commit, &index)
				.expect("seed private index");
			repo
				.apply_patch(selection, &crate::types::ApplyOptions {
					cached: true,
					index_path: Some(index.clone()),
					..Default::default()
				})
				.expect("apply selection");
			let (published, _) = repo
				.commit_reconciled(
					"selected",
					&CommitOptions {
						index_path: Some(index),
						expected_head: Some(commit.clone()),
						..Default::default()
					},
					selection,
				)
				.expect("publish");
			assert_eq!(git(root, &["show", &format!("{published}:a")]), "one\npicked");
			assert_eq!(git(root, &["rev-parse", &format!("{published}^")]), commit);
			assert_eq!(fs::read_to_string(root.join("a")).unwrap(), "one\ntwo\n");
			// A hook moves HEAD while a commit runs, so its `update-ref` loses.
			crate::testprog::write(
				&root.join(".git").join("hooks").join("commit-msg"),
				"#!/bin/sh\nexec git commit -q --allow-empty --no-verify -m moved\n",
			);
			let lost =
				repo.commit_create("lost", &CommitOptions { allow_empty: true, ..Default::default() });
			assert!(matches!(lost, Err(Error::HeadMoved { .. })), "{lost:?}");
			return;
		}
		let Some((temp, head)) = reftable_fixture() else {
			return;
		};
		let root = temp.path();
		run_with_slow_git(TEST, &root.join(".git"), "symbolic-ref rev-parse merge-base", &[
			(ROOT, root.as_os_str()),
			(HEAD, OsStr::new(&head)),
		]);
		assert_eq!(git(root, &["log", "-3", "--format=%s"]), "moved\nselected\nslow refs");
		assert_eq!(git(root, &["rev-parse", "HEAD~3"]), head);
	}

	/// The reads of a handle made for a command wait for a reftable read that
	/// takes longer than the render deadline, as it can on a loaded host. The
	/// bindings make such a handle for a publish, a `git://` read, a review or
	/// a scan. The reads of a default handle still give up.
	#[cfg(unix)]
	#[test]
	fn reftable_command_handle_reads_outlast_the_render_deadline() {
		const TEST: &str =
			"git::mutate::tests::reftable_command_handle_reads_outlast_the_render_deadline";
		const ROOT: &str = "OMP_VCS_SLOW_HANDLE_ROOT";
		const HEAD: &str = "OMP_VCS_SLOW_HANDLE_HEAD";
		if let (Some(root), Ok(head)) = (std::env::var_os(ROOT), std::env::var(HEAD)) {
			let root = Path::new(&root);
			// The control: the default handle gives up.
			let render = GitRepo::require(root).unwrap().head_sha();
			assert!(matches!(render, Err(Error::CliTimeout { .. })), "{render:?}");
			let repo = GitRepo::require(root)
				.unwrap()
				.with_read_timeout(crate::git::COMMAND_TIMEOUT);
			assert!(repo.is_reftable());
			assert_eq!(repo.head().expect("HEAD"), crate::types::HeadState::Ref {
				ref_name: "refs/heads/main".to_owned(),
				branch:   Some("main".to_owned()),
				commit:   Some(head.clone()),
			});
			assert_eq!(repo.head_sha().expect("HEAD id"), Some(head.clone()));
			assert_eq!(repo.current_branch().expect("branch").as_deref(), Some("main"));
			assert_eq!(repo.resolve_ref("main").expect("resolve"), Some(head.clone()));
			assert_eq!(repo.operation_kind().expect("operation"), None);
			assert_eq!(repo.commit_details("HEAD").expect("details").sha, head);
			let tree = repo.ls_tree("HEAD", &[]).expect("ls-tree");
			assert_eq!(
				tree
					.iter()
					.map(|entry| entry.path.as_str())
					.collect::<Vec<_>>(),
				["a"]
			);
			return;
		}
		let Some((temp, head)) = reftable_fixture() else {
			return;
		};
		let root = temp.path();
		run_with_slow_git(
			TEST,
			&root.join(".git"),
			"symbolic-ref rev-parse show ls-tree ls-files",
			&[(ROOT, root.as_os_str()), (HEAD, OsStr::new(&head))],
		);
	}

	/// Config-defined hooks (`hook.<id>.event`, git 2.54+) run exactly when
	/// `git commit` runs them; older git ignores them on both paths.
	#[cfg(unix)]
	#[test]
	fn commit_runs_config_defined_hooks_like_git_commit() {
		let (temp, repo) = fixture();
		let options = CommitOptions { allow_empty: true, ..Default::default() };
		git(temp.path(), &["config", "hook.trailer.event", "commit-msg"]);
		git(temp.path(), &["config", "hook.trailer.command", "printf '\\nHook: ran\\n' >> \"$1\""]);
		git(temp.path(), &["commit", "-q", "--allow-empty", "-m", "subject"]);
		let expected = git(temp.path(), &["log", "-1", "--format=%B"]);
		repo.commit_create("subject\n", &options).unwrap();
		assert_eq!(git(temp.path(), &["log", "-1", "--format=%B"]), expected);

		git(temp.path(), &["config", "hook.policy.event", "pre-commit"]);
		git(temp.path(), &["config", "hook.policy.command", "exit 1"]);
		let git_rejects = !Command::new("git")
			.arg("-C")
			.arg(temp.path())
			.args(["commit", "-q", "--allow-empty", "-m", "policy"])
			.status()
			.unwrap()
			.success();
		let head = git(temp.path(), &["rev-parse", "HEAD"]);
		// The cached gix handle snapshots config at first use.
		let repo = GitRepo::require(temp.path()).unwrap();
		assert_eq!(repo.commit_create("policy", &options).is_err(), git_rejects);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]) == head, git_rejects);
	}

	/// `core.hooksPath` is a git pathname: `~/` expands to `$HOME` (#22113).
	/// The test re-runs itself with a temporary `HOME` holding the hook.
	#[cfg(unix)]
	#[test]
	fn commit_hooks_path_expands_home() {
		const TEST: &str = "git::mutate::tests::commit_hooks_path_expands_home";
		if std::env::var_os("OMP_VCS_HOOKS_PATH_HOME_CHILD").is_none() {
			let home = tempfile::tempdir().unwrap();
			let output = Command::new(std::env::current_exe().unwrap())
				.args(crate::test_common::KEEP_ENV)
				.args(["--exact", TEST])
				.env("OMP_VCS_HOOKS_PATH_HOME_CHILD", "1")
				.env("HOME", home.path())
				.output()
				.unwrap();
			let stdout = String::from_utf8_lossy(&output.stdout);
			// A renamed test would run nothing and pass.
			assert!(
				output.status.success() && stdout.contains(" 1 passed;"),
				"{stdout}{}",
				String::from_utf8_lossy(&output.stderr)
			);
			return;
		}
		let hooks = PathBuf::from(std::env::var_os("HOME").unwrap()).join("hooks");
		fs::create_dir_all(&hooks).unwrap();
		let log = hooks.join("calls.log");
		for name in ["pre-commit", "commit-msg"] {
			write_hook(&hooks.join(name), &format!("echo {name} >> '{}'", log.display()), true);
		}
		let (temp, _) = fixture();
		git(temp.path(), &["config", "core.hooksPath", "~/hooks"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		repo
			.commit_create("hooked", &CommitOptions { allow_empty: true, ..Default::default() })
			.unwrap();
		assert_eq!(fs::read_to_string(&log).unwrap(), "pre-commit\ncommit-msg\n");
	}

	#[cfg(unix)]
	#[test]
	fn rejecting_hook_reports_stdout_and_stderr_in_order() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		let hooks = temp.path().join(".git").join("hooks");
		fs::create_dir_all(&hooks).unwrap();
		let hook = hooks.join("pre-commit");
		fs::write(
			&hook,
			"#!/bin/sh\necho start >&2\necho 'some-hook....Failed'\necho 'files were modified' \
			 >&2\nexit 3\n",
		)
		.unwrap();
		fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
		let err = repo
			.commit_create("rejected", &CommitOptions { allow_empty: true, ..Default::default() })
			.unwrap_err();
		let Error::Cli { exit_code, ref stderr, .. } = err else {
			panic!("expected a hook failure, got {err:?}");
		};
		assert_eq!(exit_code, 3);
		assert_eq!(stderr, "start\nsome-hook....Failed\nfiles were modified\n");
		assert_eq!(err.to_string(), "start\nsome-hook....Failed\nfiles were modified");
	}

	#[cfg(unix)]
	#[test]
	fn commit_respects_configured_signing_and_refuses_failed_signatures() {
		let (temp, _) = fixture();
		// A pre-1973 author date: git rejects a bare `<seconds> <offset>` under
		// nine digits, so the amend below proves the raw date reaches the
		// signed commit intact.
		git(temp.path(), &["commit", "-q", "--amend", "--no-edit", "--date=@86400 +0130"]);
		let key = temp.path().join("signing-key");
		let output = Command::new("ssh-keygen")
			.args(["-q", "-t", "ed25519", "-N", "", "-f"])
			.arg(&key)
			.output()
			.unwrap();
		assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
		let signers = temp.path().join("allowed-signers");
		fs::write(
			&signers,
			format!("test@example.com {}\n", fs::read_to_string(key.with_extension("pub")).unwrap()),
		)
		.unwrap();
		git(temp.path(), &["config", "gpg.format", "ssh"]);
		git(temp.path(), &["config", "user.signingkey", key.to_str().unwrap()]);
		git(temp.path(), &["config", "gpg.ssh.allowedSignersFile", signers.to_str().unwrap()]);
		git(temp.path(), &["config", "commit.gpgsign", "true"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		let identity = |rev: &str| {
			git(temp.path(), &["log", "-1", "--date=raw", "--format=%an|%ae|%ad|%cn|%ce", rev])
		};

		fs::write(temp.path().join("a"), "amended\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let amended = repo
			.commit_create("signed amend", &CommitOptions { amend: true, ..Default::default() })
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), amended);
		git(temp.path(), &["verify-commit", "HEAD"]);
		assert_eq!(identity("HEAD"), "Test|test@example.com|86400 +0130|Test|test@example.com");
		assert_eq!(git(temp.path(), &["rev-list", "--count", "HEAD"]), "1");

		let message = "subject ünïcode\n\nbody line\n";
		fs::write(temp.path().join("b"), "signed\n").unwrap();
		repo.stage_files(&["b".into()]).unwrap();
		let signed = repo
			.commit_create(message, &CommitOptions::default())
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), signed);
		git(temp.path(), &["verify-commit", "HEAD"]);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD^"]), amended);
		let raw = git(temp.path(), &["cat-file", "commit", "HEAD"]);
		assert!(raw.ends_with(&format!("\n\n{}", message.trim_end())), "{raw}");

		git(temp.path(), &["config", "user.signingkey", "/no-such-signing-key"]);
		fs::write(temp.path().join("a"), "must not commit\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let error = repo
			.commit_create("failed signer", &CommitOptions::default())
			.unwrap_err();
		assert!(matches!(error, Error::Cli { .. }), "{error:?}");
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), signed);

		// Git refuses a malformed boolean; committing unsigned instead would
		// silently drop the signature the user asked for.
		git(temp.path(), &["config", "commit.gpgsign", "sometimes"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		assert!(
			repo
				.commit_create("malformed config", &CommitOptions::default())
				.is_err()
		);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), signed);

		git(temp.path(), &["config", "commit.gpgsign", "false"]);
		let repo = GitRepo::require(temp.path()).unwrap();
		repo
			.commit_create("unsigned by choice", &CommitOptions::default())
			.unwrap();
		assert!(!git(temp.path(), &["cat-file", "-p", "HEAD"]).contains("\ngpgsig "));
	}

	/// Staged entries record the file's stat so later status calls can skip
	/// re-hashing them; a zeroed stat would force a content check every time.
	/// A file changed in the second staging began could change again within
	/// that second without its stat changing, so it records none.
	#[test]
	fn stage_files_records_the_stat_cache_unless_racy() {
		let (temp, repo) = fixture();
		let set_mtime = |path: &str, when: std::time::SystemTime| {
			fs::OpenOptions::new()
				.write(true)
				.open(temp.path().join(path))
				.and_then(|file| file.set_modified(when))
				.unwrap();
		};
		let now = std::time::SystemTime::now();
		fs::write(temp.path().join("a"), "changed content\n").unwrap();
		set_mtime("a", now - std::time::Duration::from_secs(30));
		set_mtime("b", now + std::time::Duration::from_secs(60));
		repo.stage_files(&[]).unwrap();
		let index = gix::open(temp.path()).unwrap().open_index().unwrap();
		let stat = |path: &str| index.entry_by_path(path.into()).unwrap().stat;
		let size = fs::metadata(temp.path().join("a")).unwrap().len();
		assert_eq!(u64::from(stat("a").size), size, "a records its size");
		assert_ne!(stat("a").mtime, gix::index::entry::stat::Time::default(), "a records its mtime");
		assert_eq!(stat("b"), gix::index::entry::Stat::default(), "a racy stat is not recorded");
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "M  a");
	}

	#[test]
	fn stage_files_waits_for_another_process_to_release_the_index_lock() {
		// Regression: `git add` gave up at once on a held `index.lock` (an
		// agent's `git status`), so AI staging left its new files unstaged.
		let (temp, repo) = fixture();
		fs::write(temp.path().join("new.txt"), "new\n").unwrap();
		let lock = temp.path().join(".git/index.lock");
		fs::write(&lock, b"").unwrap();
		std::thread::scope(|scope| {
			scope.spawn(|| {
				std::thread::sleep(std::time::Duration::from_millis(150));
				fs::remove_file(&lock).unwrap();
			});
			repo
				.stage_files(&["new.txt".to_owned()])
				.expect("stage once the lock is free");
		});
		assert_eq!(git(temp.path(), &["status", "--porcelain", "new.txt"]), "A  new.txt");
	}

	#[test]
	fn stage_applies_worktree_to_git_filters() {
		// Regression: staging stored raw worktree bytes, so under
		// `*.cmd text eol=crlf` a CRLF checkout staged a CRLF blob over the LF
		// HEAD blob. `stage_files(&[])` re-stages every tracked path, so every
		// untouched .cmd file surfaced as modified in both index and worktree.
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitattributes"), "*.cmd text eol=crlf\n").unwrap();
		fs::write(temp.path().join("run.cmd"), "echo one\r\necho two\r\n").unwrap();
		git(temp.path(), &["add", "."]);
		git(temp.path(), &["commit", "-qm", "crlf"]);
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");

		repo.stage_files(&[]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");

		fs::write(temp.path().join("run.cmd"), "echo one\r\necho three\r\n").unwrap();
		repo.stage_files(&["run.cmd".into()]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "M  run.cmd");
		assert_eq!(git(temp.path(), &["show", ":run.cmd"]), "echo one\necho three");
	}

	#[test]
	fn stage_all_skips_nested_gitignore_like_git_add() {
		let (temp, repo) = fixture();
		fs::create_dir_all(temp.path().join("tests/e2e/screenshots")).unwrap();
		fs::write(temp.path().join("tests/e2e/.gitignore"), "screenshots/\ntest-results/\n").unwrap();
		fs::write(temp.path().join("tests/e2e/screenshots/homepage.png"), "png").unwrap();
		fs::write(temp.path().join("tests/e2e/visible.txt"), "ok\n").unwrap();
		repo.stage_files(&[]).unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(!status.contains("screenshots"), "nested-ignored screenshot was staged:\n{status}");
		assert!(
			status.contains("tests/e2e/.gitignore"),
			"gitignore itself should be staged:\n{status}"
		);
		assert!(
			status.contains("tests/e2e/visible.txt"),
			"unignored sibling should be staged:\n{status}"
		);
	}

	#[test]
	fn stage_explicit_ignored_file_is_skipped() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitignore"), "secret\n").unwrap();
		fs::write(temp.path().join("secret"), "x\n").unwrap();
		fs::write(temp.path().join("visible"), "y\n").unwrap();
		repo
			.stage_files(&["secret".into(), "visible".into()])
			.unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(!status.contains("secret"), "explicit ignored path was staged:\n{status}");
		assert!(status.contains("visible"), "explicit unignored path should be staged:\n{status}");
	}

	#[test]
	fn stage_dot_pathspec_matches_repository_root() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("a"), "changed\n").unwrap();
		fs::write(temp.path().join(".gitignore"), "secret\n").unwrap();
		fs::write(temp.path().join("visible"), "visible\n").unwrap();
		fs::write(temp.path().join("secret"), "secret\n").unwrap();

		repo.stage_files(&[".".into()]).unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(status.contains("M  a"), "tracked root file should be staged:\n{status}");
		assert!(status.contains("A  visible"), "untracked root file should be staged:\n{status}");
		assert!(
			!git(temp.path(), &["ls-files"])
				.lines()
				.any(|path| path == "secret"),
			"ignored root file must stay untracked"
		);
	}

	#[test]
	fn stage_dot_prefixed_directory_pathspec_is_scoped() {
		let (temp, repo) = fixture();
		fs::create_dir(temp.path().join("dir")).unwrap();
		fs::write(temp.path().join("dir/tracked"), "base\n").unwrap();
		git(temp.path(), &["add", "--", "dir/tracked"]);
		git(temp.path(), &["commit", "-qm", "directory"]);
		fs::write(temp.path().join("dir/tracked"), "changed\n").unwrap();
		fs::write(temp.path().join("dir/new"), "new\n").unwrap();
		fs::write(temp.path().join("outside"), "outside\n").unwrap();

		repo.stage_files(&["./dir".into()]).unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(status.contains("M  dir/tracked"), "tracked child should be staged:\n{status}");
		assert!(status.contains("A  dir/new"), "untracked child should be staged:\n{status}");
		assert!(status.contains("?? outside"), "unrequested path should stay untracked:\n{status}");
	}

	#[test]
	fn stage_explicit_metachar_directory_is_literal() {
		let (temp, repo) = fixture();
		fs::create_dir(temp.path().join("[x]")).unwrap();
		fs::create_dir(temp.path().join("x")).unwrap();
		fs::write(temp.path().join("[x]/selected"), "selected\n").unwrap();
		fs::write(temp.path().join("x/unselected"), "unselected\n").unwrap();

		repo.stage_files(&["[x]".into()]).unwrap();
		let status = git(temp.path(), &["status", "--porcelain"]);
		assert!(
			status.contains("A  [x]/selected"),
			"literal metacharacter directory should be staged:\n{status}"
		);
		assert!(
			status.contains("?? x/"),
			"pattern lookalike directory should stay untracked:\n{status}"
		);
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn stage_all_does_not_add_nfd_duplicate_of_nfc_index_path() {
		let (temp, repo) = fixture();
		let nfc = "caf\u{e9}.txt";
		let nfd = "cafe\u{301}.txt";
		fs::write(temp.path().join(nfc), "hello\n").unwrap();
		git(temp.path(), &["add", "--", nfc]);
		git(temp.path(), &["commit", "-qm", "accent"]);
		let before = git(temp.path(), &["ls-files", "-z"]);
		assert!(
			before.split('\0').filter(|p| p.contains("caf")).count() == 1,
			"setup should track one NFC path, got {before:?}"
		);
		assert!(!before.contains('\u{301}'), "git add should store NFC, got {before:?}");

		repo.stage_files(&[]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");
		let after = git(temp.path(), &["ls-files", "-z"]);
		let cafe: Vec<_> = after.split('\0').filter(|p| p.contains("caf")).collect();
		assert_eq!(cafe, [nfc], "native add created a unicode duplicate: {after:?}");

		repo.stage_files(&[nfd.to_owned()]).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");
		let after_explicit = git(temp.path(), &["ls-files", "-z"]);
		let cafe: Vec<_> = after_explicit
			.split('\0')
			.filter(|p| p.contains("caf"))
			.collect();
		assert_eq!(cafe, [nfc], "explicit NFD add created a unicode duplicate: {after_explicit:?}");
	}

	#[cfg(unix)]
	#[test]
	fn stage_explicit_hardlink_keeps_unrelated_name() {
		let (temp, repo) = fixture();
		fs::hard_link(temp.path().join("a"), temp.path().join("link")).unwrap();
		repo.stage_files(&["link".into()]).unwrap();
		let files = git(temp.path(), &["ls-files"]);
		assert!(files.contains('a'), "tracked original must remain:\n{files}");
		assert!(
			files.contains("link"),
			"unrelated hardlink name must be staged as its own path:\n{files}"
		);
	}

	#[test]
	fn stage_keeps_distinct_nfc_and_nfd_when_precompose_is_off() {
		let temp = tempfile::tempdir().unwrap();
		git(temp.path(), &["init", "-q", "-b", "main"]);
		git(temp.path(), &["config", "user.name", "Test"]);
		git(temp.path(), &["config", "user.email", "test@example.com"]);
		git(temp.path(), &["config", "core.precomposeunicode", "false"]);
		fs::write(temp.path().join("tracked"), "base\n").unwrap();
		git(temp.path(), &["add", "."]);
		git(temp.path(), &["commit", "-qm", "base"]);
		let repo = GitRepo::require(temp.path()).unwrap();

		let nfc = "caf\u{e9}.txt";
		let nfd = "cafe\u{301}.txt";
		fs::write(temp.path().join(nfc), "nfc\n").unwrap();
		fs::write(temp.path().join(nfd), "nfd\n").unwrap();
		let nfc_body = fs::read_to_string(temp.path().join(nfc)).unwrap();
		let nfd_body = fs::read_to_string(temp.path().join(nfd)).unwrap();
		if nfc_body == nfd_body {
			return;
		}

		git(temp.path(), &["add", "--", nfc]);
		git(temp.path(), &["commit", "-qm", "nfc"]);
		repo.stage_files(&[nfd.to_owned()]).unwrap();
		let files = git(temp.path(), &["ls-files", "-z"]);
		let cafe: Vec<_> = files.split('\0').filter(|p| p.contains("caf")).collect();
		assert_eq!(cafe.len(), 2, "NFC and NFD must stay distinct when precompose is off: {files:?}");
		assert!(cafe.contains(&nfc), "{cafe:?}");
		assert!(cafe.contains(&nfd), "{cafe:?}");
	}

	/// Writes the hook `body` at `path`. A hook the commit runs is written by
	/// a child ([`crate::testprog`]): written here, a fork by another test's
	/// thread could keep it open for writing, and running it would fail with
	/// `ETXTBSY`. A hook that must not run is never run, so it is written
	/// here.
	#[cfg(unix)]
	fn write_hook(path: &Path, body: &str, executable: bool) {
		use std::os::unix::fs::PermissionsExt;
		let text = format!("#!/bin/sh\n{body}\n");
		if executable {
			crate::testprog::write(path, &text);
		} else {
			fs::write(path, text).unwrap();
			fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
		}
	}

	#[cfg(windows)]
	fn write_hook(path: &Path, body: &str, _executable: bool) {
		fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
	}

	#[test]
	fn stage_commit_survives_unadvanced_index_mtime() {
		// Regression: a commit right after staging on the same cached handle used
		// to read a stale in-memory index snapshot when the on-disk index mtime
		// did not advance past the snapshot's (sub-second writes / coarse mtime
		// filesystems), failing with "nothing to commit, working tree clean".
		let (temp, repo) = fixture();
		// Pin the mtime so the snapshot captured while staging and the index the
		// write leaves behind collide on the exact same tick.
		crate::git::pin_index_mtime(&repo);

		fs::write(temp.path().join("a"), "changed\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		// Staging bumped the mtime; forcing it back reproduces the same-tick
		// collision that made gix serve the pre-stage index.
		crate::git::pin_index_mtime(&repo);

		let sha = repo
			.commit_create("change", &CommitOptions::default())
			.unwrap();
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), sha);
		// The commit must carry the staged content, not the stale base index.
		assert_eq!(git(temp.path(), &["show", "HEAD:a"]), "changed");
	}

	#[test]
	fn commit_hooks_match_git_commit_behavior() {
		let (temp, repo) = fixture();
		let hooks = temp.path().join(".git/hooks");
		let pre_commit = hooks.join("pre-commit");
		write_hook(&pre_commit, "echo 'policy says no' >&2\nexit 1", true);
		fs::write(temp.path().join("a"), "blocked\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let before = git(temp.path(), &["rev-parse", "HEAD"]);
		let error = repo
			.commit_create("blocked", &CommitOptions::default())
			.unwrap_err();
		assert!(matches!(
			&error,
			Error::Cli { stderr, .. } if stderr.contains("policy says no")
		));
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), before);

		fs::remove_file(&pre_commit).unwrap();
		write_hook(
			&hooks.join("commit-msg"),
			"printf 'rewritten subject\\n\\nrewritten body\\n' > \"$1\"",
			true,
		);
		repo
			.commit_create("original", &CommitOptions::default())
			.unwrap();
		assert_eq!(
			git(temp.path(), &["log", "-1", "--pretty=%B"]),
			"rewritten subject\n\nrewritten body"
		);

		fs::write(temp.path().join("b"), "changed again\n").unwrap();
		repo.stage_files(&["b".into()]).unwrap();
		fs::remove_file(hooks.join("commit-msg")).unwrap();
		repo
			.commit_create("missing hook is skipped", &CommitOptions::default())
			.unwrap();

		#[cfg(unix)]
		{
			fs::write(temp.path().join("b"), "one more\n").unwrap();
			repo.stage_files(&["b".into()]).unwrap();
			write_hook(&pre_commit, "echo should-not-run >&2\nexit 1", false);
			repo
				.commit_create("non-executable hook is skipped", &CommitOptions::default())
				.unwrap();
		}
		#[cfg(unix)]
		fs::remove_file(&pre_commit).unwrap();
		repo
			.commit_create("subject\n\nbody\n\n", &CommitOptions {
				allow_empty: true,
				..CommitOptions::default()
			})
			.unwrap();
		assert_eq!(repo.commit_details("HEAD").unwrap().message, "subject\n\nbody\n");
	}

	#[test]
	fn mutate_checkout_branches_and_resets() {
		let (temp, repo) = fixture();
		repo.create_branch("other", "HEAD", false).unwrap();
		fs::write(temp.path().join("a"), "main\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		let main = repo
			.commit_create("main", &CommitOptions::default())
			.unwrap();
		fs::write(temp.path().join("a"), "dirty\n").unwrap();
		assert!(matches!(repo.checkout("other"), Err(Error::Conflict { .. })));
		fs::write(temp.path().join("a"), "main\n").unwrap();
		repo.checkout("other").unwrap();
		assert_eq!(git(temp.path(), &["symbolic-ref", "--short", "HEAD"]), "other");
		repo.checkout("main").unwrap();
		repo.reset(ResetMode::Soft, Some("HEAD^")).unwrap();
		assert!(git(temp.path(), &["status", "--porcelain"]).starts_with("M  a"));
		repo.reset(ResetMode::Hard, Some(&main)).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");
		fs::write(temp.path().join("a"), "mixed\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		repo.reset(ResetMode::Mixed, Some("HEAD^")).unwrap();
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), " M a");
		repo.reset(ResetMode::Hard, Some(&main)).unwrap();
		assert!(repo.delete_branch("other", true).unwrap());
		assert!(!repo.delete_branch("missing", true).unwrap());
	}

	#[test]
	fn checkout_restore_and_worktree_remove_honor_autocrlf() {
		// Regression: conflict and dirty checks hashed raw worktree bytes, so a
		// CRLF checkout under `core.autocrlf=true` (the Git for Windows default)
		// read as modified and blocked the next checkout or a non-forced
		// worktree removal, and restore wrote LF where git writes CRLF.
		let (temp, repo) = fixture();
		git(temp.path(), &["config", "core.autocrlf", "true"]);
		repo.create_branch("other", "HEAD", false).unwrap();
		fs::write(temp.path().join("a"), "main\n").unwrap();
		repo.stage_files(&["a".into()]).unwrap();
		repo
			.commit_create("main", &CommitOptions::default())
			.unwrap();
		repo.checkout("other").unwrap();
		assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "one\r\n");
		repo.checkout("main").unwrap();
		assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "main\r\n");
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");

		fs::write(temp.path().join("a"), "dirty\r\n").unwrap();
		assert!(matches!(repo.checkout("other"), Err(Error::Conflict { .. })));
		repo
			.restore(&RestoreOptions { files: vec!["a".into()], ..Default::default() })
			.unwrap();
		assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "main\r\n");
		assert_eq!(git(temp.path(), &["status", "--porcelain"]), "");

		let out = tempfile::tempdir().unwrap();
		let linked = out.path().join("linked-autocrlf");
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "main\r\n");
		assert!(repo.worktree_remove(&linked, false).unwrap(), "clean CRLF checkout is not dirty");
	}

	#[test]
	fn mutate_clean_and_alternate_index() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitignore"), "ignored\n").unwrap();
		repo.stage_files(&[".gitignore".into()]).unwrap();
		repo
			.commit_create("ignore", &CommitOptions::default())
			.unwrap();
		fs::write(temp.path().join("ignored"), "x").unwrap();
		fs::write(temp.path().join("untracked"), "x").unwrap();
		repo.clean(&CleanOptions::default()).unwrap();
		assert!(temp.path().join("ignored").exists());
		assert!(!temp.path().join("untracked").exists());
		repo
			.clean(&CleanOptions { ignored_only: true, ..Default::default() })
			.unwrap();
		assert!(!temp.path().join("ignored").exists());
		fs::write(temp.path().join("ignored"), "x").unwrap();
		fs::write(temp.path().join("untracked"), "x").unwrap();
		repo
			.clean(&CleanOptions { include_ignored: true, ..Default::default() })
			.unwrap();
		assert!(!temp.path().join("ignored").exists());
		assert!(!temp.path().join("untracked").exists());
		let alternate = temp.path().join("alternate-index");
		repo.read_tree("HEAD", Some(&alternate)).unwrap();
		assert_eq!(
			repo.write_tree(Some(&alternate)).unwrap(),
			git(temp.path(), &["rev-parse", "HEAD^{tree}"])
		);
	}

	#[test]
	fn clean_respects_nested_ignores_and_preserves_submodules() {
		let (temp, repo) = fixture();
		let outside = tempfile::tempdir().unwrap();
		// 1. Nested gitignore
		let nested = temp.path().join("nested");
		fs::create_dir_all(&nested).unwrap();
		fs::write(nested.join(".gitignore"), "secret.env\n").unwrap();
		repo.stage_files(&["nested/.gitignore".into()]).unwrap();
		repo
			.commit_create("add nested gitignore", &CommitOptions::default())
			.unwrap();
		fs::write(nested.join("secret.env"), "secret\n").unwrap();
		fs::write(nested.join("untracked.txt"), "delete\n").unwrap();

		// 2. Checked-out submodule
		let sub = temp.path().join("sub-repo");
		fs::create_dir_all(&sub).unwrap();
		git(&sub, &["init", "-q", "-b", "main"]);
		git(&sub, &["config", "user.email", "test@example.com"]);
		git(&sub, &["config", "user.name", "test"]);
		fs::write(sub.join("sub-file.txt"), "committed-in-sub\n").unwrap();
		git(&sub, &["add", "."]);
		git(&sub, &["commit", "-qm", "sub init"]);

		git(temp.path(), &[
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"-q",
			"add",
			sub.to_str().unwrap(),
			"my-submodule",
		]);
		git(temp.path(), &["commit", "-qm", "add submodule"]);

		let checked_out_sub = temp.path().join("my-submodule");
		fs::write(checked_out_sub.join("dirty-untracked.txt"), "sub untracked\n").unwrap();
		fs::write(checked_out_sub.join("sub-file.txt"), "sub modified\n").unwrap();

		// 3. Parent untracked file
		fs::write(temp.path().join("parent-untracked.txt"), "delete\n").unwrap();

		// 4. Global excludesfile (core.excludesFile), configured *after* `repo`'s
		//    cached gix handle was opened by the staging calls above. The clean
		//    below must observe it or `global.env` is deleted.
		let global_exclude = outside.path().join("global-excludes");
		fs::write(&global_exclude, "global.env\n").unwrap();
		git(temp.path(), &["config", "core.excludesFile", global_exclude.to_str().unwrap()]);
		fs::write(temp.path().join("global.env"), "global-secret\n").unwrap();

		// 4b. Repository-local `.git/info/exclude`
		let info_dir = repo.info().git_dir.join("info");
		fs::create_dir_all(&info_dir).unwrap();
		fs::write(info_dir.join("exclude"), "info-excluded.env\n").unwrap();
		fs::write(temp.path().join("info-excluded.env"), "info-secret\n").unwrap();

		// 5. Untracked nested repository
		let untracked_repo = temp.path().join("untracked-nested-repo");
		fs::create_dir_all(&untracked_repo).unwrap();
		git(&untracked_repo, &["init", "-q", "-b", "main"]);
		fs::write(untracked_repo.join("nested.txt"), "nested content\n").unwrap();

		// 6. Symlink to directory (must unlink the symlink, not delete the target
		//    directory)
		#[cfg(unix)]
		let target_dir = outside.path().join("target-dir");
		#[cfg(unix)]
		{
			fs::create_dir_all(&target_dir).unwrap();
			fs::write(target_dir.join("important.txt"), "keep this\n").unwrap();
			std::os::unix::fs::symlink(&target_dir, temp.path().join("symlink-to-dir")).unwrap();
		}

		// 7. Untracked directory with file inside: empty directory gets pruned
		let to_prune = temp.path().join("untracked-dir/subdir");
		fs::create_dir_all(&to_prune).unwrap();
		fs::write(to_prune.join("leaf.txt"), "leaf\n").unwrap();

		// 8. Untracked directory initially empty: pruned (-d contract)
		let initially_empty = temp.path().join("initially-empty-dir");
		fs::create_dir_all(&initially_empty).unwrap();

		// 9. Ignored empty directory: MUST SURVIVE
		let ignored_empty = temp.path().join("ignored-empty-dir");
		fs::create_dir_all(&ignored_empty).unwrap();
		let sub_gitignore = temp.path().join(".gitignore");
		let mut current_gitignore = fs::read_to_string(&sub_gitignore).unwrap_or_default();
		current_gitignore.push_str("ignored-empty-dir/\n");
		fs::write(&sub_gitignore, current_gitignore).unwrap();

		repo
			.clean(&CleanOptions { paths: vec!["nested".into()], ..Default::default() })
			.unwrap();
		assert!(
			!nested.join("untracked.txt").exists(),
			"pathspec-scoped clean removes matches under the path"
		);
		assert!(
			nested.join("secret.env").exists(),
			"pathspec-scoped clean still honors nested ignores"
		);
		assert!(
			temp.path().join("parent-untracked.txt").exists(),
			"pathspec-scoped clean leaves paths outside the pathspec"
		);
		assert!(
			initially_empty.exists(),
			"pathspec-scoped clean leaves directories outside the pathspec"
		);
		// 10. Pathspec scoping: cleaning with a pathspec prunes empty dirs inside
		//     the pathspec but preserves the parent
		let pathspec_dir = temp.path().join("pathspec-parent/child/grandchild");
		fs::create_dir_all(&pathspec_dir).unwrap();
		fs::write(pathspec_dir.join("leaf.txt"), "leaf\n").unwrap();
		repo
			.clean(&CleanOptions { paths: vec!["pathspec-parent/child".into()], ..Default::default() })
			.unwrap();
		assert!(
			!temp.path().join("pathspec-parent/child").exists(),
			"empty dir inside pathspec must be pruned"
		);
		assert!(
			temp.path().join("pathspec-parent").exists(),
			"parent directory outside pathspec must not be pruned"
		);

		repo.clean(&CleanOptions::default()).unwrap();

		// Untracked files deleted and parent directories pruned
		assert!(!temp.path().join("parent-untracked.txt").exists());
		assert!(!nested.join("untracked.txt").exists());
		assert!(!temp.path().join("untracked-dir").exists());
		assert!(!temp.path().join("pathspec-parent").exists());
		assert!(!initially_empty.exists(), "empty untracked directory must be pruned by -d");

		// Ignored empty directory MUST SURVIVE
		assert!(ignored_empty.exists(), "ignored empty directory must survive clean");

		// Nested ignored file MUST SURVIVE
		assert!(nested.join("secret.env").exists());
		assert_eq!(fs::read_to_string(nested.join("secret.env")).unwrap(), "secret\n");

		// Global excluded file MUST SURVIVE (config set after the handle was
		// cached)
		assert!(temp.path().join("global.env").exists());
		assert_eq!(fs::read_to_string(temp.path().join("global.env")).unwrap(), "global-secret\n");

		// `.git/info/exclude` file MUST SURVIVE
		assert_eq!(
			fs::read_to_string(temp.path().join("info-excluded.env")).unwrap(),
			"info-secret\n"
		);

		// Submodule files and .git MUST SURVIVE
		assert!(checked_out_sub.join(".git").exists());
		assert!(checked_out_sub.join("sub-file.txt").exists());
		assert_eq!(
			fs::read_to_string(checked_out_sub.join("sub-file.txt")).unwrap(),
			"sub modified\n"
		);
		assert!(checked_out_sub.join("dirty-untracked.txt").exists());

		// Untracked nested repo MUST SURVIVE
		assert!(untracked_repo.join(".git").exists());
		assert!(untracked_repo.join("nested.txt").exists());
		// Symlink to directory: symlink is removed, target directory content
		// survives
		#[cfg(unix)]
		{
			assert!(!temp.path().join("symlink-to-dir").exists());
			assert!(target_dir.join("important.txt").exists());
		}
	}

	#[test]
	fn clean_rejects_empty_pathspec_and_treats_dot_as_everything() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("untracked.txt"), "x").unwrap();

		let err = repo
			.clean(&CleanOptions { paths: vec![String::new()], ..Default::default() })
			.unwrap_err();
		assert!(
			err.to_string()
				.contains("empty string is not a valid pathspec"),
			"{err}"
		);
		assert!(
			temp.path().join("untracked.txt").exists(),
			"an empty pathspec must not widen to the whole worktree"
		);

		repo
			.clean(&CleanOptions { paths: vec!["./".into()], ..Default::default() })
			.unwrap();
		assert!(!temp.path().join("untracked.txt").exists(), "`.` selects everything like git");
	}

	/// The index is read before anything changes: when that read fails, the
	/// linked worktree keeps its `.git` pointer and its `HEAD`. The index is
	/// made a directory, which no user can read as a file (root reads a mode
	/// 000 file), and the worktree sits in a directory of its own, so runs at
	/// the same time do not share it.
	#[cfg(unix)]
	#[test]
	fn detach_git_dir_does_not_mutate_when_index_snapshot_fails() {
		let (temp, repo) = fixture();
		let linked_dir = tempfile::tempdir().unwrap();
		let linked = linked_dir.path().join("linked-unreadable-index");
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();
		let common = fs::canonicalize(repo.info().common_dir.clone()).unwrap();
		let linked_repo = GitRepo::require(&linked).unwrap();
		let index_path = linked_repo.info().git_dir.join("index");
		let index = fs::read(&index_path).unwrap();
		let pointer_before = fs::read(linked.join(".git")).unwrap();
		fs::remove_file(&index_path).unwrap();
		fs::create_dir(&index_path).unwrap();

		let result = detach_git_dir(&linked, &common);
		fs::remove_dir(&index_path).unwrap();
		fs::write(&index_path, index).unwrap();
		assert!(
			matches!(
				&result,
				Err(Error::Io(err)) if err.kind() == std::io::ErrorKind::IsADirectory
			),
			"the detach did not stop at the index read"
		);
		assert_eq!(fs::read(linked.join(".git")).unwrap(), pointer_before);
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), git(&linked, &["rev-parse", "HEAD"]));
	}

	#[test]
	fn worktree_registration_paths_are_accepted_by_git() {
		let (temp, repo) = fixture();
		let linked_dir = tempfile::tempdir().unwrap();
		let linked = linked_dir.path().to_path_buf();
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();

		let admin = registered_admin(&linked.join(".git")).unwrap().unwrap();
		assert_eq!(
			fs::read_to_string(linked.join(".git")).unwrap(),
			format!("gitdir: {}\n", git_metadata_path(&admin))
		);
		assert_eq!(
			fs::read_to_string(admin.join("gitdir")).unwrap(),
			format!("{}\n", git_metadata_path(&linked.join(".git")))
		);

		let listed = git(temp.path(), &["worktree", "list", "--porcelain"]);
		let expected = format!("worktree {}", git_metadata_path(&linked));
		assert!(listed.lines().any(|line| line == expected), "{listed}");
		git(temp.path(), &["worktree", "repair", linked.to_str().unwrap()]);
	}

	/// `worktree_prune` drops only an entry whose checkout is known to be
	/// gone and that nobody locked. As `git worktree prune`, it keeps a
	/// locked entry (a worktree on a disk that is not mounted here). It does
	/// not follow a final symlink: a dangling `locked`, or a dangling `.git`
	/// where the checkout's `.git` was, keeps the entry (git keeps both as
	/// well for an absolute `gitdir`). Stricter than git, it also keeps an
	/// entry it cannot judge: a relative `gitdir`, whether or not it names a
	/// checkout, a `gitdir` it cannot read, a target it cannot check, or a
	/// file in place of the entry's directory.
	#[test]
	fn worktree_prune_keeps_locked_and_unsure_entries() {
		let (_temp, repo) = fixture();
		let add = |name: &str| {
			let dir = tempfile::tempdir().unwrap();
			let linked = dir.path().join(name);
			repo
				.worktree_add(&linked, "main", WorktreeAddOptions {
					detach:       true,
					clone:        WorktreeClone::Off,
					keep_changes: false,
					lock:         None,
				})
				.unwrap();
			let admin = registered_admin(&linked.join(".git")).unwrap().unwrap();
			// Set the lock state here, whatever an add-time wrapper did.
			let _ = fs::remove_file(admin.join("locked"));
			(dir, linked, admin)
		};
		let (_live_dir, _live, live) = add("live");
		let (dead_dir, _dead, dead) = add("dead");
		let (locked_dir, _locked, locked) = add("locked");
		fs::write(locked.join("locked"), "on a disk that is not mounted\n").unwrap();
		drop(dead_dir);
		drop(locked_dir);
		#[cfg(unix)]
		let (dangling_lock, dangling_git, _dangling_git_dir) = {
			let nowhere = tempfile::tempdir().unwrap().path().join("nowhere");
			let (dangling_lock_dir, _, dangling_lock) = add("dangling-lock");
			std::os::unix::fs::symlink(&nowhere, dangling_lock.join("locked")).unwrap();
			drop(dangling_lock_dir);
			let (dangling_git_dir, dangling_git_worktree, dangling_git) = add("dangling-git");
			fs::remove_file(dangling_git_worktree.join(".git")).unwrap();
			std::os::unix::fs::symlink(&nowhere, dangling_git_worktree.join(".git")).unwrap();
			(dangling_lock, dangling_git, dangling_git_dir)
		};
		let worktrees = repo.info().common_dir.join("worktrees");
		let relative = worktrees.join("relative");
		fs::create_dir_all(&relative).unwrap();
		fs::write(relative.join("gitdir"), "../../elsewhere/.git\n").unwrap();
		// A relative `gitdir` that names, from the entry's directory, a
		// checkout which is there.
		let relative_live = worktrees.join("relative-live");
		fs::create_dir_all(&relative_live).unwrap();
		let relative_checkout = repo.info().common_dir.join("relative-checkout");
		fs::create_dir_all(&relative_checkout).unwrap();
		fs::write(relative_checkout.join(".git"), "gitdir: elsewhere\n").unwrap();
		fs::write(relative_live.join("gitdir"), "../../relative-checkout/.git\n").unwrap();
		let no_gitdir = worktrees.join("no-gitdir");
		fs::create_dir_all(&no_gitdir).unwrap();
		let empty_gitdir = worktrees.join("empty-gitdir");
		fs::create_dir_all(&empty_gitdir).unwrap();
		fs::write(empty_gitdir.join("gitdir"), "\n").unwrap();
		// A directory in place of the `gitdir` file cannot be read as one.
		let unreadable_gitdir = worktrees.join("unreadable-gitdir");
		fs::create_dir_all(unreadable_gitdir.join("gitdir")).unwrap();
		let not_a_directory = worktrees.join("not-a-directory");
		fs::write(&not_a_directory, "").unwrap();
		#[cfg(unix)]
		let (unknowable, _loop_dir) = {
			// A lookup through a link to itself fails with ELOOP, not "not found".
			let loop_dir = tempfile::tempdir().unwrap();
			let looped = loop_dir.path().join("loop");
			std::os::unix::fs::symlink(&looped, &looped).unwrap();
			let unknowable = worktrees.join("unknowable-target");
			fs::create_dir_all(&unknowable).unwrap();
			let target = looped.join("checkout/.git");
			fs::write(unknowable.join("gitdir"), format!("{}\n", target.display())).unwrap();
			(unknowable, loop_dir)
		};

		repo.worktree_prune().unwrap();

		assert!(live.exists(), "a live worktree's entry was pruned");
		assert!(!dead.exists(), "a dead worktree's entry was kept");
		assert!(locked.exists(), "a locked dead worktree's entry was pruned");
		assert!(relative.exists(), "an entry whose relative gitdir names nothing was pruned");
		assert!(relative_live.exists(), "an entry whose relative gitdir names a checkout was pruned");
		assert!(!no_gitdir.exists(), "an entry with no gitdir file was kept");
		assert!(!empty_gitdir.exists(), "an entry with an empty gitdir was kept");
		assert!(unreadable_gitdir.exists(), "an entry whose gitdir cannot be read was pruned");
		assert!(not_a_directory.exists(), "a file in place of an entry was pruned");
		#[cfg(unix)]
		{
			assert!(
				dangling_lock.exists(),
				"a dead worktree's entry whose `locked` is a dangling link was pruned"
			);
			assert!(
				dangling_git.exists(),
				"an entry whose checkout's `.git` is a dangling link was pruned"
			);
			assert!(unknowable.exists(), "an entry whose target cannot be checked was pruned");
		}
	}

	#[test]
	fn clone_first_worktree_reconciles_source_state_to_target_tree() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitignore"), "build/\n").unwrap();
		git(temp.path(), &["add", ".gitignore"]);
		git(temp.path(), &["commit", "-qm", "ignore build"]);
		git(temp.path(), &["checkout", "-qb", "target"]);
		fs::write(temp.path().join("a"), "target\n").unwrap();
		fs::remove_file(temp.path().join("b")).unwrap();
		fs::write(temp.path().join("c"), "added\n").unwrap();
		git(temp.path(), &["add", "-A"]);
		git(temp.path(), &["commit", "-qm", "target tree"]);
		git(temp.path(), &["checkout", "-q", "main"]);
		fs::write(temp.path().join("a"), "dirty\n").unwrap();
		fs::write(temp.path().join("untracked"), "untracked\n").unwrap();
		fs::create_dir_all(temp.path().join("build")).unwrap();
		fs::write(temp.path().join("build/out.txt"), "ignored\n").unwrap();

		let out = tempfile::tempdir().unwrap();
		let linked = out.path().join("linked-clone-first");
		let result = repo
			.worktree_add(&linked, "target", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();

		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "target\n");
		assert_eq!(fs::read_to_string(linked.join("c")).unwrap(), "added\n");
		assert!(!linked.join("b").exists());
		assert!(!linked.join("untracked").exists());
		assert!(
			fs::read_to_string(linked.join(".git"))
				.unwrap()
				.starts_with("gitdir: ")
		);
		let linked_repo = GitRepo::require(&linked).unwrap();
		assert_eq!(
			fs::read_to_string(&linked_repo.info().head_path).unwrap(),
			"ref: refs/heads/target\n"
		);
		let gix = linked_repo.gix().unwrap();
		let mut status = status_with_fresh_index(&gix, "git status")
			.unwrap()
			.untracked_files(gix::status::UntrackedFiles::Files)
			.into_iter(std::iter::empty::<BString>())
			.unwrap();
		assert!(status.next().is_none());

		if result.cloned_with.is_some() {
			assert_eq!(fs::read_to_string(linked.join("build/out.txt")).unwrap(), "ignored\n");
		} else {
			assert!(!linked.join("build/out.txt").exists());
			assert!(result.clone_error.is_none(), "{:?}", result.clone_error);
		}
		let _ = repo.worktree_remove(&linked, true);
	}

	#[cfg(unix)]
	#[test]
	fn clone_first_worktree_handles_read_only_entries_copied_from_the_source() {
		use std::os::unix::fs::PermissionsExt;
		let chmod = |path: &Path, mode: u32| {
			fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
		};
		let (temp, repo) = fixture();
		if !clone_works_on(temp.path()) {
			return;
		}
		let destination = tempfile::tempdir().unwrap();
		let linked = destination.path().join("linked");
		let _writable = Writable(vec![temp.path().to_owned(), destination.path().to_owned()]);
		fs::write(temp.path().join(".gitignore"), "kept/\n").unwrap();
		fs::write(temp.path().join("c"), "three\n").unwrap();
		git(temp.path(), &["add", "c"]);
		git(temp.path(), &["add", ".gitignore"]);
		git(temp.path(), &["commit", "-qm", "ignore kept"]);
		git(temp.path(), &["branch", "target"]);
		fs::write(temp.path().join("a"), "newer\n").unwrap();
		fs::write(temp.path().join("b"), "newer\n").unwrap();
		git(temp.path(), &["rm", "-q", "c"]);
		git(temp.path(), &["commit", "-qam", "newer a and b, no c"]);
		// These are source-ignored caches, so a clean clone carries them
		// before the target's ignore rules remove the disposable copies.
		fs::write(temp.path().join(".gitignore"), "kept/\nc/\ncache/\n").unwrap();
		chmod(&temp.path().join("a"), 0o444);
		// Group and other may write, the owner may not.
		chmod(&temp.path().join("b"), 0o464);
		// `c` collides with the file the target tracks there.
		for name in ["c", "cache", "kept"] {
			let dir = temp.path().join(name);
			fs::create_dir(&dir).unwrap();
			fs::write(dir.join("data"), "generated\n").unwrap();
			chmod(&dir.join("data"), 0o444);
			chmod(&dir, 0o555);
		}

		let result = repo
			.worktree_add(&linked, "target", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();

		assert_eq!(result.clone_error, None);
		assert!(result.cloned_with.is_some());
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "one\n");
		assert_ne!(fs::metadata(linked.join("a")).unwrap().permissions().mode() & 0o200, 0);
		assert_eq!(fs::read_to_string(linked.join("b")).unwrap(), "two\n");
		assert_eq!(fs::read_to_string(linked.join("c")).unwrap(), "three\n");
		assert!(!linked.join("cache").exists());
		assert_eq!(fs::read_to_string(linked.join("kept/data")).unwrap(), "generated\n");
		let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
		assert_eq!(mode(&linked.join("kept")), 0o555);
		// Only the clone is unlocked; the source keeps its permissions.
		assert_eq!(mode(&temp.path().join("a")), 0o444);
		assert_eq!(mode(&temp.path().join("b")), 0o464);
		assert_eq!(mode(&temp.path().join("cache")), 0o555);
	}

	#[cfg(unix)]
	#[test]
	fn clone_first_worktree_leaves_read_only_files_behind_a_symlinked_parent() {
		use std::os::unix::fs::PermissionsExt;
		let (temp, repo) = fixture();
		if !clone_works_on(temp.path()) {
			return;
		}
		fs::create_dir(temp.path().join("dir")).unwrap();
		fs::write(temp.path().join("dir/file"), "tracked\n").unwrap();
		git(temp.path(), &["add", "dir"]);
		git(temp.path(), &["commit", "-qm", "add dir"]);
		git(temp.path(), &["branch", "target"]);
		git(temp.path(), &["rm", "-rq", "dir"]);
		git(temp.path(), &["commit", "-qm", "drop dir"]);
		// An untracked symlink where the target tracks a directory; the clone
		// copies it, so `dir/file` resolves outside the clone.
		let outside = tempfile::tempdir().unwrap();
		let outside_file = outside.path().join("file");
		fs::write(&outside_file, "outside\n").unwrap();
		fs::set_permissions(&outside_file, fs::Permissions::from_mode(0o444)).unwrap();
		std::os::unix::fs::symlink(outside.path(), temp.path().join("dir")).unwrap();
		fs::write(temp.path().join(".git/info/exclude"), "dir\n").unwrap();

		let destination = tempfile::tempdir().unwrap();
		let linked = destination.path().join("linked");
		let result = repo
			.worktree_add(&linked, "target", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();

		assert_eq!(result.clone_error, None);
		assert!(result.cloned_with.is_some());
		assert_eq!(fs::read_to_string(&outside_file).unwrap(), "outside\n");
		assert!(fs::symlink_metadata(linked.join("dir")).unwrap().is_dir());
		assert_eq!(fs::read_to_string(linked.join("dir/file")).unwrap(), "tracked\n");
	}

	#[cfg(unix)]
	#[test]
	fn clone_first_worktree_never_deletes_through_a_symlinked_parent() {
		let (temp, repo) = fixture();
		if !clone_works_on(temp.path()) {
			return;
		}
		git(temp.path(), &["branch", "target"]);
		fs::create_dir(temp.path().join("dir")).unwrap();
		fs::write(temp.path().join("dir/file"), "tracked\n").unwrap();
		git(temp.path(), &["add", "dir"]);
		git(temp.path(), &["commit", "-qm", "add dir"]);
		// The tracked directory replaced by a symlink: the clone copies it, so
		// `dir/file`, which the target drops, resolves outside the clone.
		let outside = tempfile::tempdir().unwrap();
		let outside_file = outside.path().join("file");
		fs::write(&outside_file, "outside\n").unwrap();
		fs::remove_dir_all(temp.path().join("dir")).unwrap();
		std::os::unix::fs::symlink(outside.path(), temp.path().join("dir")).unwrap();
		fs::write(temp.path().join(".git/info/exclude"), "dir\n").unwrap();

		let destination = tempfile::tempdir().unwrap();
		let linked = destination.path().join("linked");
		let result = repo
			.worktree_add(&linked, "target", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();

		assert_eq!(result.clone_error, None);
		assert!(result.cloned_with.is_some());
		assert_eq!(fs::read_to_string(&outside_file).unwrap(), "outside\n");
		// The source ignores `dir`, and a clean clone carries what the source
		// ignores as it is: the symlink stays, still naming the outside
		// directory, which the target's removal of `dir/file` did not enter.
		assert_eq!(fs::read_link(linked.join("dir")).unwrap(), outside.path());
	}

	#[cfg(unix)]
	#[test]
	fn failed_clone_cleanup_leaves_no_read_only_tree_for_the_fallback() {
		use std::os::unix::fs::PermissionsExt;
		let temp = tempfile::tempdir().unwrap();
		let linked = temp.path().join("linked");
		// The registration lock lives in the common dir, which must exist.
		let common = temp.path().join("common");
		fs::create_dir(&common).unwrap();
		let pending = PendingWorktree::begin(&linked, &common, "ref: refs/heads/main", None).unwrap();
		let nested = linked.join("cache/nested");
		fs::create_dir_all(&nested).unwrap();
		fs::write(nested.join("data"), "generated\n").unwrap();
		for dir in [&nested, &linked.join("cache")] {
			fs::set_permissions(dir, fs::Permissions::from_mode(0o555)).unwrap();
		}

		pending.reset_tree().unwrap();
		assert_eq!(fs::read_dir(&linked).unwrap().count(), 0);
		let admin = pending.admin.clone();
		drop(pending);

		assert!(!linked.exists());
		assert!(!admin.exists());
	}

	/// Whether any host-available clone backend can actually clone a tree
	/// on `dir`'s filesystem. `omp_iso::clone_candidates` is a host-level
	/// probe only: Linux reports reflink support even when the temp dir
	/// sits on ext4, where `FICLONE` fails with `EOPNOTSUPP`.
	fn clone_works_on(dir: &Path) -> bool {
		let source = dir.join("clone-probe-src");
		let target = dir.join("clone-probe-dst");
		fs::create_dir_all(&source).unwrap();
		fs::write(source.join("file"), b"probe\n").unwrap();
		let works = omp_iso::clone_candidates(None).into_iter().any(|kind| {
			let _ = fs::remove_dir_all(&target);
			omp_iso::backend(kind)
				.clone_tree(&source, &target, &omp_iso::CloneExclusions::default())
				.is_ok()
		});
		let _ = fs::remove_dir_all(&source);
		let _ = fs::remove_dir_all(&target);
		works
	}

	#[test]
	fn clone_first_worktree_inside_the_source_skips_itself_other_worktrees_and_dotenv() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitignore"), ".worktrees/\n.env\nbuild/\n").unwrap();
		fs::write(temp.path().join(".env.example"), "KEY=\n").unwrap();
		git(temp.path(), &["add", ".gitignore", ".env.example"]);
		git(temp.path(), &["commit", "-qm", "ignores"]);
		fs::write(temp.path().join(".env"), "KEY=secret\n").unwrap();
		fs::create_dir_all(temp.path().join("build")).unwrap();
		fs::write(temp.path().join("build/out.txt"), "ignored\n").unwrap();
		fs::create_dir_all(temp.path().join(".worktrees")).unwrap();
		fs::write(temp.path().join(".worktrees/notes"), "kept\n").unwrap();
		git(temp.path(), &["worktree", "add", "-q", "-b", "other", ".worktrees/other"]);
		git(temp.path(), &["branch", "new"]);
		let clone_works = clone_works_on(temp.path());

		let linked = temp.path().join(".worktrees/new");
		let result = repo
			.worktree_add(&linked, "new", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();

		assert_eq!(result.cloned_with.is_some(), clone_works, "{:?}", result.clone_error);
		assert!(!linked.join(".worktrees/new").exists());
		assert!(!linked.join(".worktrees/other").exists());
		assert!(!linked.join(".env").exists());
		assert_eq!(fs::read_to_string(linked.join(".env.example")).unwrap(), "KEY=\n");
		if clone_works {
			assert_eq!(fs::read_to_string(linked.join(".worktrees/notes")).unwrap(), "kept\n");
			assert_eq!(fs::read_to_string(linked.join("build/out.txt")).unwrap(), "ignored\n");
		}
		let listed = git(temp.path(), &["worktree", "list", "--porcelain"]);
		assert!(listed.contains(".worktrees/new"), "{listed}");
	}

	#[test]
	fn clone_first_worktree_at_source_head_needs_no_checkout() {
		let (temp, repo) = fixture();
		git(temp.path(), &["branch", "same-as-head"]);
		let out = tempfile::tempdir().unwrap();
		let linked = out.path().join("linked-clone-noop");
		let clone_works = clone_works_on(temp.path());
		let result = repo
			.worktree_add(&linked, "same-as-head", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();
		if clone_works {
			assert!(
				result.cloned_with.is_some(),
				"an identical tree must not fail the clone path: {:?}",
				result.clone_error
			);
		} else {
			assert!(result.cloned_with.is_none());
			assert!(result.clone_error.is_none(), "{:?}", result.clone_error);
		}
		assert_eq!(git(&linked, &["rev-parse", "HEAD"]), git(temp.path(), &["rev-parse", "HEAD"]));
		assert_eq!(git(&linked, &["status", "--porcelain"]), "");
		let _ = repo.worktree_remove(&linked, true);
	}

	#[test]
	fn automatic_worktree_clone_reports_sparse_checkout_failure() {
		if omp_iso::clone_candidates(None).is_empty() {
			return;
		}
		let (temp, repo) = fixture();
		git(temp.path(), &["config", "core.sparseCheckout", "true"]);
		let linked = temp.path().join("linked");
		let result = repo
			.worktree_add(&linked, "HEAD", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();

		assert!(result.cloned_with.is_none());
		assert!(
			result
				.clone_error
				.is_some_and(|reason| reason.contains("core.sparseCheckout"))
		);
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "one\n");
	}

	#[test]
	fn preferred_worktree_clone_reports_unsupported_filesystem() {
		let Some(kind) = omp_iso::clone_candidates(None).into_iter().next() else {
			return;
		};
		let (temp, repo) = fixture();
		if clone_works_on(temp.path()) {
			return;
		}
		let linked = temp.path().join("linked");
		let result = repo
			.worktree_add(&linked, "HEAD", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Prefer(kind),
				keep_changes: false,
				lock:         None,
			})
			.unwrap();

		assert!(result.cloned_with.is_none());
		assert!(result.clone_error.is_some());
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "one\n");
	}

	// `git -C <bare> worktree add` must use the bare repository even when it is
	// nested in a checkout, and the bare `HEAD` checks out nothing (git's rule).
	#[test]
	fn worktree_add_from_a_bare_repository_nested_in_a_checkout() {
		let (temp, _) = fixture();
		let bare = temp.path().join("mirrors").join("bare.git");
		git(temp.path(), &["clone", "-q", "--bare", ".", &bare.to_string_lossy()]);
		git(&bare, &["config", "core.autocrlf", "false"]);

		let enclosing = GitRepo::discover(&bare).unwrap().unwrap();
		assert_eq!(enclosing.root(), temp.path(), "plain discovery climbs to the checkout");
		let repo = GitRepo::discover_with_git_dirs(&bare.join("refs"))
			.unwrap()
			.unwrap();
		assert_eq!(repo.root(), bare);
		assert!(!repo.has_worktree());

		let out = tempfile::tempdir().unwrap();
		let linked = out.path().join("wt");
		let result = repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       false,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();
		assert_eq!(result.cloned_with, None);
		assert_eq!(git(&linked, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
		assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "one\n");
		assert!(git(&bare, &["worktree", "list"]).contains("[main]"));
	}

	#[test]
	fn worktree_add_keep_changes_carries_dirty_state_on_both_paths() {
		for clone in [WorktreeClone::Auto, WorktreeClone::Off] {
			let (temp, repo) = fixture();
			fs::write(temp.path().join(".gitignore"), "build/\n").unwrap();
			git(temp.path(), &["add", ".gitignore"]);
			git(temp.path(), &["commit", "-qm", "ignore build"]);
			fs::write(temp.path().join("a"), "staged\n").unwrap();
			git(temp.path(), &["add", "a"]);
			fs::write(temp.path().join("a"), "staged then edited\n").unwrap();
			fs::remove_file(temp.path().join("b")).unwrap();
			fs::create_dir_all(temp.path().join("new/dir")).unwrap();
			fs::write(temp.path().join("new/dir/untracked"), "untracked\n").unwrap();
			fs::create_dir_all(temp.path().join("build")).unwrap();
			fs::write(temp.path().join("build/out.txt"), "ignored\n").unwrap();
			git(temp.path(), &["branch", "kept"]);

			let out = tempfile::tempdir().unwrap();
			let linked = out.path().join("linked-keep");
			let result = repo
				.worktree_add(&linked, "kept", WorktreeAddOptions {
					detach: false,
					clone,
					keep_changes: true,
					lock: None,
				})
				.unwrap();
			if clone == WorktreeClone::Off {
				assert!(result.cloned_with.is_none());
			}

			assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "staged then edited\n");
			assert!(!linked.join("b").exists());
			assert_eq!(fs::read_to_string(linked.join("new/dir/untracked")).unwrap(), "untracked\n");
			assert_eq!(
				linked.join("build/out.txt").exists(),
				result.cloned_with.is_some(),
				"ignored files ride along only with a clone"
			);
			assert_eq!(
				git(&linked, &["status", "--porcelain"]),
				git(temp.path(), &["status", "--porcelain"]),
				"linked worktree must report the same staged/unstaged/untracked set"
			);
			assert_eq!(git(&linked, &["rev-parse", "HEAD"]), git(temp.path(), &["rev-parse", "HEAD"]));
			assert_eq!(git(&linked, &["symbolic-ref", "HEAD"]), "refs/heads/kept");
			// The source keeps its own dirty state untouched.
			assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "staged then edited\n");

			let rejected = repo.worktree_add(
				&out.path().join("linked-keep-rejected"),
				"HEAD~1",
				WorktreeAddOptions { detach: true, clone, keep_changes: true, lock: None },
			);
			assert!(rejected.is_err(), "keep_changes must require the source HEAD as target");
			let _ = repo.worktree_remove(&linked, true);
		}
	}

	#[test]
	fn worktree_add_keep_changes_carries_staged_only_state_without_phantom_edits() {
		for clone in [WorktreeClone::Auto, WorktreeClone::Off] {
			let (temp, repo) = fixture();
			fs::write(temp.path().join("c"), "three\n").unwrap();
			git(temp.path(), &["add", "c"]);
			git(temp.path(), &["commit", "-qm", "add c"]);
			// The source keeps its LF files; a plain checkout under autocrlf
			// writes CRLF, so clean files land at a different size.
			git(temp.path(), &["config", "core.autocrlf", "true"]);
			fs::write(temp.path().join("a"), "staged only\n").unwrap();
			git(temp.path(), &["add", "a"]);
			git(temp.path(), &["rm", "-q", "b"]);
			fs::write(temp.path().join("added"), "staged add\n").unwrap();
			git(temp.path(), &["add", "added"]);
			let source_status = git(temp.path(), &["status", "--porcelain"]);
			assert_eq!(source_status, "M  a\nA  added\nD  b");
			git(temp.path(), &["branch", "kept-staged"]);

			let out = tempfile::tempdir().unwrap();
			let linked = out.path().join("linked-keep-staged");
			let result = repo
				.worktree_add(&linked, "kept-staged", WorktreeAddOptions {
					detach: false,
					clone,
					keep_changes: true,
					lock: None,
				})
				.unwrap();
			if clone == WorktreeClone::Off {
				assert!(result.cloned_with.is_none());
			}

			assert_eq!(fs::read_to_string(linked.join("a")).unwrap(), "staged only\n");
			assert_eq!(fs::read_to_string(linked.join("added")).unwrap(), "staged add\n");
			assert!(!linked.join("b").exists());
			assert_eq!(
				git(&linked, &["status", "--porcelain"]),
				source_status,
				"clean and staged-only files must not read as unstaged edits"
			);
			let _ = repo.worktree_remove(&linked, true);
		}
	}

	#[test]
	fn mutate_worktree_and_detach() {
		let (temp, repo) = fixture();
		let out = tempfile::tempdir().unwrap();
		let linked = out.path().join("linked-mut");
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();
		assert!(
			git(temp.path(), &["worktree", "list", "--porcelain"])
				.contains(git_metadata_path(&linked).as_ref())
		);
		assert!(repo.worktree_remove(&linked, true).unwrap());

		let linked = out.path().join("linked-detach");
		repo
			.worktree_add(&linked, "main", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Off,
				keep_changes: false,
				lock:         None,
			})
			.unwrap();
		let common = fs::canonicalize(repo.info().common_dir.clone()).unwrap();
		let source_head = git(temp.path(), &["rev-parse", "HEAD"]);
		assert_eq!(detach_git_dir(&linked, &common).unwrap(), DetachGitDirResult::Detached);
		let alternates = fs::read_to_string(linked.join(".git/objects/info/alternates")).unwrap();
		assert!(alternates.contains(common.join("objects").to_string_lossy().as_ref()));
		assert_eq!(git(&linked, &["rev-parse", "HEAD"]), git(temp.path(), &["rev-parse", "HEAD"]));
		assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), source_head);
		assert!(
			!git(temp.path(), &["worktree", "list", "--porcelain"])
				.contains(git_metadata_path(&linked).as_ref())
		);
		assert!(repo.worktree_prune().is_ok());
		let _ = fs::remove_dir_all(linked);
	}

	/// Runs `step` on another thread while this thread holds the registration
	/// lock of `common` (`omp_iso::worktree_registration`), as the rcopy
	/// isolation backend holds it around its `git worktree add`. Once `step` is
	/// inside the wait for that lock (`threads_waiting_for`), `while_waiting`
	/// runs: it checks what `step` must not have done yet, and may act as
	/// another process would. Then the lock is let go and `step` finishes.
	///
	/// Panics when `step` finishes without ever waiting: it took no lock.
	fn while_waiting_for_the_registration_lock(
		common: &Path,
		step: impl FnOnce() + Send + 'static,
		while_waiting: impl FnOnce(),
	) {
		use omp_iso::worktree_registration::{lock_worktree_registrations, threads_waiting_for};
		let held = lock_worktree_registrations(common).unwrap();
		let worker = std::thread::spawn(step);
		let deadline = std::time::Instant::now() + std::time::Duration::from_mins(1);
		while threads_waiting_for(common) == 0 {
			if worker.is_finished() {
				drop(held);
				worker.join().unwrap();
				panic!("the step finished without waiting for the registration lock this thread held");
			}
			assert!(
				std::time::Instant::now() < deadline,
				"the step neither waited for the registration lock nor finished"
			);
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
		while_waiting();
		drop(held);
		worker.join().unwrap();
	}

	/// The names of the registrations in `worktrees/` of `common`.
	fn registrations(common: &Path) -> Vec<String> {
		let Ok(entries) = fs::read_dir(common.join("worktrees")) else {
			return Vec::new();
		};
		let mut names: Vec<_> = entries
			.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
			.collect();
		names.sort();
		names
	}

	/// A linked worktree of the fixture, made by git at `<trees>/<dir>/wt`.
	fn add_tree(temp: &TempDir, trees: &Path, dir: &str) -> PathBuf {
		let tree = trees.join(dir).join("wt");
		fs::create_dir_all(tree.parent().unwrap()).unwrap();
		git(temp.path(), &["worktree", "add", "-q", "--detach", tree.to_str().unwrap(), "HEAD"]);
		tree
	}

	/// `worktree_remove` checks the registration and deletes the checkout and
	/// the registration under the registration lock: nothing is gone while it
	/// waits for the lock.
	#[test]
	fn worktree_remove_deletes_nothing_until_it_holds_the_registration_lock() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		let common = repo.info().common_dir.clone();
		let (root, target) = (temp.path().to_path_buf(), tree.clone());
		while_waiting_for_the_registration_lock(
			&common,
			move || {
				let removed = GitRepo::require(&root)
					.unwrap()
					.worktree_remove(&target, true);
				assert!(matches!(removed, Ok(true)), "{removed:?}");
			},
			|| {
				assert!(tree.join(".git").is_file(), "the checkout went before the lock was held");
				assert_eq!(registrations(&common), ["wt"], "the registration went before the lock");
			},
		);
		assert!(!tree.exists(), "the checkout is still there");
		assert!(registrations(&common).is_empty(), "the registration is still there");
	}

	/// A removal that is not forced runs its clean check once it holds the
	/// registration lock: a tracked file edited while it waits for the lock
	/// keeps the tree, as an edit made before the removal keeps it (the
	/// control). A clean check from before the wait would delete the edit.
	#[test]
	fn worktree_remove_keeps_a_tree_edited_while_it_waits_for_the_registration_lock() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let before = add_tree(&temp, trees.path(), "before");
		fs::write(before.join("a"), "edited before the removal\n").unwrap();
		let removed = repo.worktree_remove(&before, false);
		assert!(matches!(removed, Ok(false)), "control: {removed:?}");
		assert!(before.join("a").is_file(), "control: the edited tree went");
		let tree = add_tree(&temp, trees.path(), "a");
		let common = repo.info().common_dir.clone();
		let (root, target) = (temp.path().to_path_buf(), tree.clone());
		while_waiting_for_the_registration_lock(
			&common,
			move || {
				let removed = GitRepo::require(&root)
					.unwrap()
					.worktree_remove(&target, false);
				assert!(
					matches!(removed, Ok(false)),
					"the removal took a tree edited while it waited: {removed:?}"
				);
			},
			|| {
				fs::write(tree.join("a"), "edited while the removal waited\n").unwrap();
				assert_eq!(git(&tree, &["status", "--porcelain"]), " M a", "control");
			},
		);
		assert_eq!(fs::read_to_string(tree.join("a")).unwrap(), "edited while the removal waited\n");
	}

	/// The race a late lock lets in: while the removal waits for the lock, a
	/// prune and an add of another tree run (`git worktree prune` and
	/// `git worktree add` of a tree with the same name). The removal must
	/// take its own registration only, and leave the other tree working.
	#[test]
	fn worktree_remove_never_deletes_a_registration_made_while_it_waits() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		let common = repo.info().common_dir.clone();
		let (root, target) = (temp.path().to_path_buf(), tree.clone());
		let mut replacement = None;
		while_waiting_for_the_registration_lock(
			&common,
			move || {
				let removed = GitRepo::require(&root)
					.unwrap()
					.worktree_remove(&target, true);
				assert!(matches!(removed, Ok(true)), "{removed:?}");
			},
			|| {
				git(temp.path(), &["worktree", "prune", "--expire", "now"]);
				replacement = Some(add_tree(&temp, trees.path(), "b"));
			},
		);
		let replacement = replacement.unwrap();
		assert!(!tree.exists(), "the removed checkout is still there");
		let status = Command::new("git")
			.arg("-C")
			.arg(&replacement)
			.args(["status", "--porcelain"])
			.output()
			.unwrap();
		assert!(
			status.status.success(),
			"the other tree lost its registration: {}",
			String::from_utf8_lossy(&status.stderr)
		);
		assert_eq!(registrations(&common).len(), 1, "{:?}", registrations(&common));
	}

	/// `worktree_prune` judges and deletes a dead registration under the
	/// registration lock.
	#[test]
	fn worktree_prune_deletes_nothing_until_it_holds_the_registration_lock() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		fs::remove_dir_all(&tree).unwrap();
		let common = repo.info().common_dir.clone();
		let root = temp.path().to_path_buf();
		while_waiting_for_the_registration_lock(
			&common,
			move || GitRepo::require(&root).unwrap().worktree_prune().unwrap(),
			|| assert_eq!(registrations(&common), ["wt"], "the prune did not wait for the lock"),
		);
		assert!(registrations(&common).is_empty(), "the dead registration is still there");
	}

	/// `detach_git_dir` reads the tree's registration, unlinks its `.git` and
	/// deletes the registration under the source's registration lock.
	#[test]
	fn detach_git_dir_deletes_nothing_until_it_holds_the_registration_lock() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		let common = repo.info().common_dir.clone();
		let (source, target) = (common.clone(), tree.clone());
		while_waiting_for_the_registration_lock(
			&common,
			move || {
				assert_eq!(detach_git_dir(&target, &source).unwrap(), DetachGitDirResult::Detached);
			},
			|| {
				assert!(tree.join(".git").is_file(), "the tree's .git went before the lock was held");
				assert_eq!(registrations(&common), ["wt"], "the registration went before the lock");
			},
		);
		assert!(tree.join(".git").is_dir(), "the tree has no git dir of its own");
		assert!(registrations(&common).is_empty(), "the registration is still there");
	}

	/// The race a late lock lets in, for a detach: a prune and an add of a tree
	/// with the same name run while it waits; the other tree keeps working.
	#[test]
	fn detach_git_dir_never_deletes_a_registration_made_while_it_waits() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		let common = repo.info().common_dir.clone();
		let source = common.clone();
		let mut replacement = None;
		while_waiting_for_the_registration_lock(
			&common,
			move || {
				assert_eq!(detach_git_dir(&tree, &source).unwrap(), DetachGitDirResult::Detached);
			},
			|| {
				git(temp.path(), &["worktree", "prune", "--expire", "now"]);
				replacement = Some(add_tree(&temp, trees.path(), "b"));
			},
		);
		let replacement = replacement.unwrap();
		let status = Command::new("git")
			.arg("-C")
			.arg(&replacement)
			.args(["status", "--porcelain"])
			.output()
			.unwrap();
		assert!(
			status.status.success(),
			"the other tree lost its registration: {}",
			String::from_utf8_lossy(&status.stderr)
		);
		assert_eq!(registrations(&common).len(), 1, "{:?}", registrations(&common));
	}

	/// Stock git takes no registration lock. A `git worktree prune` and a
	/// `git worktree add` of another tree of the same name run where
	/// `detach_git_dir` has unlinked the tree's `.git` and not yet deleted
	/// its registration ([`deletion_gap`]): the other tree's registration must
	/// stay.
	#[test]
	fn detach_git_dir_never_deletes_a_registration_stock_git_makes_in_its_gap() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		let common = repo.info().common_dir.clone();
		let other = trees.path().join("b").join("wt");
		fs::create_dir_all(other.parent().unwrap()).unwrap();
		let (root, made) = (temp.path().to_path_buf(), other.clone());
		DELETION_GAP.with(|gap| {
			*gap.borrow_mut() = Some(Box::new(move || {
				git(&root, &["worktree", "prune", "--expire", "now"]);
				git(&root, &["worktree", "add", "-q", "--detach", made.to_str().unwrap(), "HEAD"]);
			}));
		});
		assert_eq!(detach_git_dir(&tree, &common).unwrap(), DetachGitDirResult::Detached);
		assert!(DELETION_GAP.with(|gap| gap.borrow().is_none()), "control: the gap never ran");
		let status = Command::new("git")
			.arg("-C")
			.arg(&other)
			.args(["status", "--porcelain"])
			.output()
			.unwrap();
		assert!(
			status.status.success(),
			"the other tree lost its registration: {}",
			String::from_utf8_lossy(&status.stderr)
		);
		assert_eq!(registrations(&common).len(), 1, "{:?}", registrations(&common));
		assert!(tree.join(".git").is_dir(), "the tree has no git dir of its own");
	}

	/// Stock git takes no registration lock. A `git worktree prune` and a
	/// `git worktree add` of another tree of the same name run where
	/// `worktree_remove` has deleted the checkout and not yet its
	/// registration ([`deletion_gap`]): the other tree's registration must
	/// stay.
	#[test]
	fn worktree_remove_never_deletes_a_registration_stock_git_makes_in_its_gap() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		let common = repo.info().common_dir.clone();
		let other = trees.path().join("b").join("wt");
		fs::create_dir_all(other.parent().unwrap()).unwrap();
		let (root, made) = (temp.path().to_path_buf(), other.clone());
		DELETION_GAP.with(|gap| {
			*gap.borrow_mut() = Some(Box::new(move || {
				git(&root, &["worktree", "prune", "--expire", "now"]);
				git(&root, &["worktree", "add", "-q", "--detach", made.to_str().unwrap(), "HEAD"]);
			}));
		});
		let removed = repo.worktree_remove(&tree, true);
		assert!(matches!(removed, Ok(true)), "{removed:?}");
		assert!(DELETION_GAP.with(|gap| gap.borrow().is_none()), "control: the gap never ran");
		let status = Command::new("git")
			.arg("-C")
			.arg(&other)
			.args(["status", "--porcelain"])
			.output()
			.unwrap();
		assert!(
			status.status.success(),
			"the other tree lost its registration: {}",
			String::from_utf8_lossy(&status.stderr)
		);
		assert_eq!(registrations(&common).len(), 1, "{:?}", registrations(&common));
		assert!(!tree.exists(), "the removed checkout is still there");
	}

	/// Where the clean filter of
	/// [`worktree_remove_runs_an_omp_step_of_its_clean_filter_under_its_lock`]
	/// finds the repository whose prune [`prune_in_a_clean_filter`] runs.
	const FILTER_REPO: &str = "OMP_VCS_TEST_FILTER_REPO";

	/// The clean filter that compares a tracked file of the tree may run an
	/// omp step of this repository that takes the registration lock (here
	/// omp's prune, in a child process of this test binary). A removal that
	/// is not forced runs that clean check under the lock, and the filter
	/// gets the holder variable: its step runs under the removal's lock,
	/// rather than wait for it for ever. The driver's name holds `=`, and
	/// its command `"`, `'` and `;`: the override keeps each as it is. Unix
	/// only: the filter is a shell command.
	#[cfg(unix)]
	#[test]
	fn worktree_remove_runs_an_omp_step_of_its_clean_filter_under_its_lock() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join(".gitattributes"), "a filter=omp=prune\n").unwrap();
		git(temp.path(), &["add", ".gitattributes"]);
		git(temp.path(), &["commit", "-qm", "attributes"]);
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		let log = trees.path().join("filter.log");
		let command = format!(
			"{FILTER_REPO}='{root}' '{exe}' {keep} --exact \
			 git::mutate::tests::prune_in_a_clean_filter --ignored --nocapture --test-threads=1 \
			 >>\"{log}\" 2>&1; cat",
			root = temp.path().display(),
			exe = std::env::current_exe().unwrap().display(),
			keep = crate::test_common::KEEP_ENV.join(" "),
			log = log.display(),
		);
		git(temp.path(), &["config", "filter.omp=prune.clean", &command]);
		let removed = repo.worktree_remove(&tree, false);
		let said = fs::read_to_string(&log).unwrap_or_default();
		let under = "pruned under the remover's lock";
		assert!(said.contains(under), "the clean filter ran no prune under the lock:\n{said}");
		assert!(!said.contains("DEADLOCK"), "{said}");
		assert!(matches!(removed, Ok(true)), "{removed:?}\n{said}");
		assert!(!tree.exists(), "the checkout is still there");
	}

	/// Run by the clean filter of the row above: omp's prune of
	/// [`FILTER_REPO`], which says whether it ran under the remover's lock
	/// (its holder variable). Prints `DEADLOCK` and exits 3 when the prune
	/// still waits for the registration lock after 30 s.
	#[test]
	#[ignore = "run by a clean filter"]
	fn prune_in_a_clean_filter() {
		let repo = PathBuf::from(std::env::var_os(FILTER_REPO).expect("run by a clean filter"));
		let (done, finished) = std::sync::mpsc::channel();
		std::thread::spawn(move || {
			let pruned = GitRepo::require(&repo)
				.and_then(|repo| repo.worktree_prune())
				.map_err(|err| err.to_string());
			let _ = done.send(pruned);
		});
		match finished.recv_timeout(std::time::Duration::from_secs(30)) {
			Ok(Ok(())) => {
				let held = std::env::var_os(omp_iso::worktree_registration::HOLDER_ENV).is_some();
				println!(
					"pruned {}",
					if held {
						"under the remover's lock"
					} else {
						"with no holder"
					}
				);
			},
			Ok(Err(err)) => panic!("the prune failed: {err}"),
			Err(_) => {
				println!("DEADLOCK: the prune waited 30 s for the registration lock");
				std::process::exit(3);
			},
		}
	}

	/// The holder variable reaches the shell that runs a filter driver as it
	/// is, quotes and `%f` included: gix puts a file's name in place of
	/// every `%f` of a driver's command.
	#[cfg(unix)]
	#[test]
	fn the_holder_variable_survives_the_drivers_shell_and_its_substitution() {
		use std::os::unix::ffi::OsStrExt as _;
		let value = b"12:ab:0:/tmp/it's 100%f done\xff";
		let quoted = shell_quoted(value);
		assert!(!quoted.windows(2).any(|pair| pair == b"%f"), "{}", quoted.as_bstr());
		let script = [b"printf %s ".as_slice(), &quoted].concat();
		let output = Command::new("sh")
			.arg("-c")
			.arg(OsStr::from_bytes(&script))
			.output()
			.unwrap();
		assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
		assert_eq!(output.stdout, value);
	}

	/// An empty driver command (`filter.<name>.clean=`) is no filter git
	/// runs, and gix cannot run it. With the holder variable's `export` ahead
	/// of it, it would be a filter that succeeds and prints nothing, and an
	/// edit of a tracked file committed empty would read as no edit: a
	/// removal that is not forced must keep it. Stock `git worktree remove`
	/// refuses the same edit (the control).
	#[test]
	fn worktree_remove_keeps_an_edit_under_an_empty_clean_command() {
		let (temp, repo) = fixture();
		fs::write(temp.path().join("data"), "").unwrap();
		fs::write(temp.path().join(".gitattributes"), "data filter=empty\n").unwrap();
		git(temp.path(), &["add", "data", ".gitattributes"]);
		git(temp.path(), &["commit", "-qm", "empty data"]);
		git(temp.path(), &["config", "filter.empty.clean", ""]);
		let trees = tempfile::tempdir().unwrap();
		let stock = add_tree(&temp, trees.path(), "stock");
		fs::write(stock.join("data"), "edited\n").unwrap();
		let refused = Command::new("git")
			.arg("-C")
			.arg(temp.path())
			.args(["worktree", "remove"])
			.arg(&stock)
			.output()
			.unwrap();
		assert!(!refused.status.success(), "control: stock git removed an edited tree");
		assert!(stock.join("data").is_file(), "control");
		let tree = add_tree(&temp, trees.path(), "a");
		fs::write(tree.join("data"), "edited\n").unwrap();
		let removed = repo.worktree_remove(&tree, false);
		assert!(!matches!(removed, Ok(true)), "the removal took an edited tree: {removed:?}");
		assert_eq!(fs::read_to_string(tree.join("data")).unwrap(), "edited\n");
	}

	/// A registration lock that cannot be taken (its file cannot be opened)
	/// refuses `worktree_remove`, `worktree_prune` and `detach_git_dir`, and
	/// none of them deletes anything: there is no lock of this process alone
	/// to fall back to.
	#[test]
	fn a_registration_lock_that_cannot_be_taken_refuses_every_deletion() {
		let (temp, repo) = fixture();
		let trees = tempfile::tempdir().unwrap();
		let tree = add_tree(&temp, trees.path(), "a");
		let dead = add_tree(&temp, trees.path(), "dead");
		fs::remove_dir_all(&dead).unwrap();
		let common = repo.info().common_dir.clone();
		let before = registrations(&common);
		assert_eq!(before, ["wt", "wt1"], "control");
		fs::create_dir(common.join(omp_iso::worktree_registration::LOCK_FILE)).unwrap();
		let removed = repo.worktree_remove(&tree, true);
		assert!(removed.is_err(), "worktree_remove without the lock: {removed:?}");
		assert!(repo.worktree_prune().is_err(), "worktree_prune without the lock");
		let detached = detach_git_dir(&tree, &common);
		assert!(detached.is_err(), "detach_git_dir without the lock: {detached:?}");
		assert!(tree.join(".git").is_file(), "the tree's .git went");
		assert_eq!(registrations(&common), before, "a registration went");
	}

	#[test]
	fn private_commit_index_keeps_sparse_checkout_paths_out_of_hook_diff() {
		for sparse_index in [false, true] {
			let (temp, repo) = fixture();
			for path in
				["kept/inside", "away-kept/inside", "awayfile", "away/outside", "away/deep/outside"]
			{
				let file = temp.path().join(path);
				fs::create_dir_all(file.parent().unwrap()).unwrap();
				fs::write(file, "content\n").unwrap();
			}
			git(temp.path(), &["add", "."]);
			git(temp.path(), &["commit", "-qm", "sparse paths"]);
			git(temp.path(), &[
				"sparse-checkout",
				"init",
				"--cone",
				if sparse_index {
					"--sparse-index"
				} else {
					"--no-sparse-index"
				},
			]);
			git(temp.path(), &["sparse-checkout", "set", "kept", "away-kept"]);
			assert!(!temp.path().join("away").exists());

			let shared = temp.path().join(".git/index");
			let private = temp.path().join(".git/private.index");
			repo.read_tree_keeping_sparse("HEAD", &private).unwrap();
			let git_on = |index: &Path, args: &[&str]| {
				let output = Command::new("git")
					.arg("-C")
					.arg(temp.path())
					.env("GIT_INDEX_FILE", index)
					.args(args)
					.output()
					.unwrap();
				assert!(
					output.status.success(),
					"git {args:?}: {}",
					String::from_utf8_lossy(&output.stderr)
				);
				String::from_utf8(output.stdout).unwrap()
			};
			assert_eq!(git_on(&private, &["diff", "--name-only"]), "", "sparse index: {sparse_index}");
			assert_eq!(
				git_on(&private, &["ls-files", "-t"]),
				git_on(&shared, &["ls-files", "-t"]),
				"sparse index: {sparse_index}; excluded paths must stay skipped without excluding \
				 prefix neighbors"
			);
		}
	}

	/// A `working-tree-encoding` gix cannot apply fails the restore and leaves
	/// the file alone, instead of writing the blob's bytes unconverted.
	#[test]
	fn restore_with_unavailable_working_tree_encoding_fails_and_keeps_file() {
		let (temp, repo) = fixture();
		fs::write(
			temp.path().join(".git/info/attributes"),
			"a working-tree-encoding=NO-SUCH-ENCODING\n",
		)
		.unwrap();
		fs::write(temp.path().join("a"), "dirty\n").unwrap();
		let result = repo.restore(&RestoreOptions { files: vec!["a".into()], ..Default::default() });
		assert!(result.is_err(), "restore wrote a file it could not encode: {result:?}");
		assert_eq!(fs::read_to_string(temp.path().join("a")).unwrap(), "dirty\n");
	}
}
