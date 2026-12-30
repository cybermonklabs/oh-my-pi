//! A revision naming an object by more hex digits than the repository's object
//! ids have (41 to 64 in a SHA-1 repository). gix reads such a name as a
//! SHA-256 prefix, and its pack lookup compares that prefix with 20-byte SHA-1
//! ids through gix-hash `Prefix::cmp_oid`, which indexes past their end and
//! panics: "index out of bounds: the len is 20 but the index is 20". Every
//! entry point that resolves a revision must return an error instead.

use std::{
	any::Any,
	fs,
	panic::{AssertUnwindSafe, catch_unwind},
	path::Path,
	process::Command,
};

use pi_vcs::{
	git::GitRepo,
	types::{ApplyOptions, DiffOptions, ResetMode, RestoreOptions},
};
use tempfile::TempDir;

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

/// A SHA-1 repository with one commit, its objects loose or packed. Returns
/// the commit's full id.
fn fixture(packed: bool) -> (TempDir, GitRepo, String) {
	let temp = tempfile::tempdir().unwrap();
	git(temp.path(), &["init", "-q", "--object-format=sha1", "-b", "main"]);
	git(temp.path(), &["config", "user.name", "Test"]);
	git(temp.path(), &["config", "user.email", "test@example.com"]);
	fs::write(temp.path().join("a"), "one\n").unwrap();
	// A file whose name is a long hex run: a path is never an object name.
	fs::write(temp.path().join(format!("{}.txt", "c".repeat(64))), "two\n").unwrap();
	git(temp.path(), &["add", "."]);
	git(temp.path(), &["commit", "-qm", "base"]);
	if packed {
		git(temp.path(), &["gc", "-q", "--prune=now"]);
		let loose = fs::read_dir(temp.path().join(".git/objects"))
			.unwrap()
			.map(|entry| entry.unwrap())
			.filter(|entry| entry.file_name().len() == 2)
			.map(|fan_out| fs::read_dir(fan_out.path()).unwrap().count())
			.sum::<usize>();
		assert_eq!(loose, 0, "gc left loose objects");
	}
	let head = git(temp.path(), &["rev-parse", "HEAD"]);
	assert_eq!(head.len(), 40);
	let repo = GitRepo::require(temp.path()).unwrap();
	(temp, repo, head)
}

fn panic_text(payload: &(dyn Any + Send)) -> String {
	payload
		.downcast_ref::<&str>()
		.map(|text| (*text).to_owned())
		.or_else(|| payload.downcast_ref::<String>().cloned())
		.unwrap_or_else(|| "<non-string panic payload>".to_owned())
}

/// Each entry point that resolves a revision, called with `spec` wherever it
/// takes one. Returns, per entry point, whether it failed or succeeded, or the
/// text of its panic.
fn resolve_everywhere(repo: &GitRepo, spec: &str) -> Vec<(&'static str, Result<bool, String>)> {
	macro_rules! call {
		($name:literal, $resolved:expr) => {
			(
				$name,
				catch_unwind(AssertUnwindSafe(|| $resolved)).map_err(|payload| panic_text(&*payload)),
			)
		};
	}
	let source = RestoreOptions {
		source:   Some(spec.to_owned()),
		staged:   true,
		worktree: false,
		files:    vec!["a".to_owned()],
	};
	let diff_base = DiffOptions { base: Some(spec.to_owned()), ..DiffOptions::default() };
	let diff_head = DiffOptions {
		base: Some("HEAD".to_owned()),
		head: Some(spec.to_owned()),
		..DiffOptions::default()
	};
	// A patch whose context does not match falls back to its recorded base
	// blob, which `index` names.
	let patch = format!(
		"diff --git a/a b/a\nindex {spec}..{spec} 100644\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-none\n+x\n"
	);
	let three_way = ApplyOptions { cached: true, three_way: true, ..ApplyOptions::default() };
	vec![
		call!("create_branch", repo.create_branch("probe", spec, true).is_ok()),
		call!("checkout", repo.checkout(spec).is_ok()),
		call!("reset", repo.reset(ResetMode::Soft, Some(spec)).is_ok()),
		call!(
			"read_tree",
			repo
				.read_tree(spec, Some(&repo.root().join(".git/probe-index")))
				.is_ok()
		),
		call!("restore", repo.restore(&source).is_ok()),
		call!("commit_tree tree", repo.commit_tree(spec, &[], "m\n", None).is_ok()),
		call!(
			"commit_tree parent",
			repo
				.commit_tree("HEAD", &[spec.to_owned()], "m\n", None)
				.is_ok()
		),
		call!("show_commit", repo.show_commit(spec, None).is_ok()),
		call!("cherry_pick", repo.cherry_pick(spec).is_ok()),
		call!("resolve_ref", repo.resolve_ref(spec).is_ok_and(|id| id.is_some())),
		call!("short_id", repo.short_id(spec).is_ok()),
		call!("rev_list_range base", repo.rev_list_range(spec, "HEAD").is_ok()),
		call!("rev_list_range head", repo.rev_list_range("HEAD", spec).is_ok()),
		call!("rev_list_touching", repo.rev_list_touching(spec, "a", 1).is_ok()),
		call!("merge_base a", repo.merge_base(spec, "HEAD").is_ok()),
		call!("merge_base b", repo.merge_base("HEAD", spec).is_ok()),
		call!("commit_details", repo.commit_details(spec).is_ok()),
		call!("ls_tree", repo.ls_tree(spec, &[]).is_ok()),
		call!("show_blob", repo.show_blob(&format!("{spec}:a"), None).is_ok()),
		call!("changed_files base", repo.changed_files(&diff_base).is_ok()),
		call!("changed_files head", repo.changed_files(&diff_head).is_ok()),
		call!("apply_patch three-way base", repo.apply_patch(&patch, &three_way).is_ok()),
	]
}

#[test]
fn a_hex_name_longer_than_the_object_id_is_an_error_not_a_panic() {
	let mut failures = Vec::new();
	for packed in [false, true] {
		let (_temp, repo, head) = fixture(packed);
		let specs = [
			// The logged input: a full id with one more digit.
			format!("{head}0"),
			// The longest name gix reads as a prefix (64 digits).
			format!("{head}{}", "0".repeat(24)),
			// With navigation after it.
			format!("{head}0~0"),
			format!("{head}0^{{commit}}"),
			// In `git describe` output, long and short.
			format!("v1-1-g{head}0"),
			format!("{head}0-dirty"),
			// In a range, before or after a short id.
			format!("HEAD..{head}0"),
			format!("{}..{head}0", &head[..7]),
			format!("{head}0..{}", &head[..7]),
			// Before a syntax error.
			format!("{head}0^{{"),
			// Too long for gix to read as a prefix at all.
			format!("{head}{}", "0".repeat(25)),
		];
		for spec in &specs {
			for (entry, outcome) in resolve_everywhere(&repo, spec) {
				match outcome {
					Ok(false) => {},
					Ok(true) => failures.push(format!("packed={packed} {entry}({spec}): resolved")),
					Err(panic) => {
						failures.push(format!("packed={packed} {entry}({spec}): panicked: {panic}"))
					},
				}
			}
		}
		assert!(
			!git(repo.root(), &["for-each-ref", "--format=%(refname)"]).contains("probe"),
			"packed={packed}: a branch was created from a refused name"
		);
	}
	assert!(failures.is_empty(), "{} failures:\n{}", failures.len(), failures.join("\n"));
}

#[test]
fn the_refusal_says_why() {
	for packed in [false, true] {
		let (_temp, repo, head) = fixture(packed);
		let spec = format!("{head}0");
		let refused = catch_unwind(AssertUnwindSafe(|| repo.short_id(&spec)))
			.map_err(|payload| panic_text(&*payload));
		let Ok(Err(err)) = refused else {
			panic!("packed={packed}: short_id({spec}) gave {refused:?}");
		};
		let text = err.to_string();
		let why = format!(
			"not a valid object name: \"{spec}\" names an object by 41 hex digits, but object ids in \
			 this repository have 40"
		);
		assert!(text.contains(&why), "packed={packed}: {text}");
	}
}

#[test]
fn full_and_short_ids_and_long_hex_paths_and_ref_names_still_resolve() {
	for packed in [false, true] {
		let (_temp, repo, head) = fixture(packed);
		repo.create_branch("full", &head, false).unwrap();
		repo.create_branch("short", &head[..7], false).unwrap();
		for branch in ["full", "short"] {
			assert_eq!(git(repo.root(), &["rev-parse", branch]), head, "packed={packed} {branch}");
		}
		assert_eq!(repo.resolve_ref(&head).unwrap().as_deref(), Some(head.as_str()));
		assert_eq!(repo.resolve_ref(&head[..7]).unwrap().as_deref(), Some(head.as_str()));
		assert!(head.starts_with(&repo.short_id(&head).unwrap()), "packed={packed}");
		assert!(head.starts_with(&repo.short_id(&head[..7]).unwrap()), "packed={packed}");
		assert_eq!(repo.commit_details(&head[..7]).unwrap().message, "base");
		assert_eq!(
			repo
				.resolve_ref(&format!("v1-1-g{head}"))
				.unwrap()
				.as_deref(),
			Some(head.as_str())
		);
		assert_eq!(repo.rev_list_range(&head[..7], &head).unwrap(), Vec::<String>::new());
		// A long hex run in a path or a ref name is no object name.
		let path_spec = format!("{}:{}.txt", &head[..7], "c".repeat(64));
		assert!(repo.show_blob(&path_spec, None).is_ok(), "packed={packed} {path_spec}");
		let branch = format!("topic/{head}0");
		repo.create_branch(&branch, "HEAD", false).unwrap();
		assert_eq!(repo.resolve_ref(&branch).unwrap().as_deref(), Some(head.as_str()));
	}
}
