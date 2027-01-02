//! Local tests (see README.md): the work a lookup does as the number of pack
//! indices grows, and that a pack written after the store opened is found.

use std::{
    collections::HashSet,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

use gix_hash::{ObjectId, Prefix};
use gix_object::Find;

use super::{IndexCtx, RefreshMode, Store};

fn git(dir: &Path, args: &[&str], input: Option<&[u8]>) -> String {
    let mut child = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("git runs");
    if let Some(input) = input {
        child.stdin.take().expect("piped").write_all(input).expect("git reads its input");
    }
    let output = child.wait_with_output().expect("git ends");
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).expect("utf-8")
}

/// The commit `main` points at, or `None` before its first commit.
fn tip(dir: &Path) -> Option<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "--verify", "--quiet", "refs/heads/main"])
        .output()
        .expect("git runs");
    // `--verify --quiet` exits 1, printing nothing, for a ref that does not exist.
    assert!(output.status.success() || output.stdout.is_empty(), "git rev-parse failed");
    output.status.success().then(|| String::from_utf8(output.stdout).expect("utf-8").trim().to_owned())
}

/// Appends `count` commits to `main`, each in a pack of its own, and returns
/// their ids, oldest first. `first` numbers the commits so that no two are
/// equal.
fn commit_in_own_packs(dir: &Path, first: usize, count: usize) -> Vec<ObjectId> {
    let parent = tip(dir);
    let mut input = Vec::new();
    for i in first..first + count {
        let message = format!("c{i}\n");
        let data = format!("{i}\n");
        write!(
            input,
            "commit refs/heads/main\ncommitter T <t@example.com> {} +0000\ndata {}\n{message}",
            1_700_000_000 + i,
            message.len()
        )
        .unwrap();
        if let (true, Some(parent)) = (i == first, &parent) {
            writeln!(input, "from {parent}").unwrap();
        }
        write!(input, "M 100644 inline f.txt\ndata {}\n{data}\ncheckpoint\n\n", data.len()).unwrap();
    }
    input.extend_from_slice(b"done\n");
    let args = ["-c", "fastimport.unpackLimit=0", "fast-import", "--quiet", "--done"];
    git(dir, &args, Some(&input));
    git(dir, &["rev-list", "--reverse", &format!("--max-count={count}"), "refs/heads/main"], None)
        .lines()
        .map(|line| ObjectId::from_hex(line.as_bytes()).expect("hex id"))
        .collect()
}

fn repository(dir: &Path) {
    git(dir, &["init", "--quiet", "--bare"], None);
}

/// The calls that load every index of `store` after the last marker it
/// published, with refreshes off.
fn calls_to_load_every_index(store: &Store) -> usize {
    let mut marker = store.collect_snapshot().marker;
    let mut calls = 0;
    while let Some(snapshot) = store
        .load_one_index(IndexCtx {
            refresh_mode: RefreshMode::Never,
            marker,
            loose_compression: store.loose_compression,
        })
        .expect("indices load")
    {
        marker = snapshot.marker;
        calls += 1;
        assert!(calls < 1_000, "the store keeps reporting new indices");
    }
    calls
}

fn full(id: ObjectId) -> Prefix {
    Prefix::new(&id, id.kind().len_in_hex()).expect("full-length prefix")
}

fn short(id: ObjectId) -> Prefix {
    Prefix::new(&id, 12).expect("short prefix")
}

#[test]
fn loading_every_index_takes_logarithmic_calls_and_a_refresh_does_not_reload_them() {
    let tmp = tempfile::tempdir().unwrap();
    repository(tmp.path());
    commit_in_own_packs(tmp.path(), 0, 64);
    let handle = crate::at(tmp.path().join("objects"), gix_hash::Kind::Sha1).unwrap();
    let store = handle.store_ref();

    // The first call reads the disk; then batches of 1, 1, 2, 4, 8, 16 and 32
    // indices. One index per call would take 65 calls.
    let calls = calls_to_load_every_index(store);
    assert!(calls <= 8, "{calls} calls loaded 64 indices");
    assert_eq!(store.metrics().open_reachable_indices, 64, "not every index loaded");

    // A refresh that sees one new pack loads that index alone: the 64 loaded
    // ones are not counted again, one call each.
    commit_in_own_packs(tmp.path(), 64, 1);
    let marker = store.collect_snapshot().marker;
    let refreshed = store
        .load_one_index(IndexCtx {
            refresh_mode: RefreshMode::AfterAllIndicesLoaded,
            marker,
            loose_compression: store.loose_compression,
        })
        .unwrap();
    assert!(refreshed.is_some(), "the refresh found the new pack");
    assert_eq!(store.metrics().open_reachable_indices, 65, "the refresh counted a loaded index as its load");
    assert_eq!(calls_to_load_every_index(store), 0, "the walk after the refresh loaded indices again");
}

#[test]
fn a_found_full_id_needs_no_refresh_but_a_short_id_and_a_miss_refresh_as_before() {
    let tmp = tempfile::tempdir().unwrap();
    repository(tmp.path());
    let mut ids = commit_in_own_packs(tmp.path(), 0, 8);
    git(tmp.path(), &["multi-pack-index", "write"], None);
    ids.extend(commit_in_own_packs(tmp.path(), 8, 8));
    let handle = crate::at(tmp.path().join("objects"), gix_hash::Kind::Sha1).unwrap();
    let lookup = |prefix: Prefix| handle.lookup_prefix(prefix, Some(&mut HashSet::new())).unwrap();
    let refreshes = || handle.store_ref().metrics().num_refreshes;

    // The first lookup reads the disk once, to open the store, and not again once it has found the id.
    assert_eq!(lookup(full(ids[15])), Some(Ok(ids[15])));
    let before = refreshes();
    assert_eq!(before, 1, "the first lookup of a found full-length id read the disk again");
    for &id in &ids {
        assert_eq!(lookup(full(id)), Some(Ok(id)));
        assert_eq!(handle.lookup_prefix(full(id), None).unwrap(), Some(Ok(id)));
    }
    assert_eq!(refreshes(), before, "a found full-length id read the disk again");

    assert_eq!(lookup(short(ids[0])), Some(Ok(ids[0])));
    assert_eq!(refreshes(), before + 1, "a short id refreshes");
    let absent = ObjectId::from_hex(b"0123456789abcdef0123456789abcdef01234567").unwrap();
    assert_eq!(lookup(full(absent)), None);
    assert_eq!(refreshes(), before + 2, "a missing full-length id refreshes");
    // A set the caller filled before holds another id: that is no sign that this id was found.
    let mut holds_another = HashSet::from([ids[0]]);
    assert_eq!(handle.lookup_prefix(full(absent), Some(&mut holds_another)).unwrap(), Some(Ok(ids[0])));
    assert_eq!(refreshes(), before + 3, "a set that holds another id stood for a found id");
}

#[test]
fn a_pack_written_after_the_first_lookup_is_found_by_full_id_short_id_and_find() {
    let tmp = tempfile::tempdir().unwrap();
    repository(tmp.path());
    let ids = commit_in_own_packs(tmp.path(), 0, 4);
    let handle = crate::at(tmp.path().join("objects"), gix_hash::Kind::Sha1).unwrap();
    let lookup = |prefix: Prefix| handle.lookup_prefix(prefix, Some(&mut HashSet::new())).unwrap();
    assert_eq!(lookup(full(ids[3])), Some(Ok(ids[3])));

    let by_full = commit_in_own_packs(tmp.path(), 4, 1)[0];
    assert_eq!(lookup(full(by_full)), Some(Ok(by_full)));
    let by_short = commit_in_own_packs(tmp.path(), 5, 1)[0];
    assert_eq!(lookup(short(by_short)), Some(Ok(by_short)));
    let by_find = commit_in_own_packs(tmp.path(), 6, 1)[0];
    let mut buf = Vec::new();
    let found = handle.try_find(&by_find, &mut buf).unwrap().expect("the new commit is found");
    assert_eq!(found.kind, gix_object::Kind::Commit);
    assert_eq!(handle.store_ref().metrics().open_reachable_indices, 7);
}
