# gix-odb (vendored)

Vendored copy of [gix-odb](https://github.com/GitoxideLabs/gitoxide/tree/main/gix-odb)
0.87.0, the object store of gix 0.90. jj-lib reaches it through gix, so both
VCS backends use this copy. The workspace `Cargo.toml` routes the registry
dependency here through `[patch.crates-io]`, and `MODULE.bazel` gives gix
the edge that cargo-bazel drops. Dual-licensed under MIT (`LICENSE-MIT`) or
Apache-2.0 (`LICENSE-APACHE`).

The first commit that added this directory holds the crates.io package
unchanged, byte for byte (`Cargo.toml.orig` and `.cargo_vcs_info.json`
included); `git diff` against it shows every local change.

## Packaging changes

`Cargo.toml` differs from the package's so that the crate is a workspace
member that adds no crate to `Cargo.lock` and moves no version in it. The
lock only gains the optional `serde` edges that cargo records for the
`serde` feature of a member, which nothing enables:

- `rust-version.workspace = true` and `publish = false`, as the other
  vendored crates, and no `resolver` key (a member's is ignored).
- No dev-dependencies: they serve upstream's test suite, which the package
  does not ship, and would add crates to `Cargo.lock` for nothing.
- No optional `document-features` dependency: it adds two crates to
  `Cargo.lock` and only renders the feature list on docs.rs. `[lints.rust]`
  declares its cfg value so that `lib.rs` stays as upstream wrote it, but
  for the two doc examples under "Local changes".
- `doctest = false` in `[lib]`, where the package has `doctest = true`:
  the doc examples include `tests/doctest.rs`, which the package does not
  ship, so they cannot build here, and `BUILD.bazel` has no
  `rust_doc_test` for the same reason. This keeps a plain `cargo test`
  from building them; an explicit `cargo test --doc` overrides it.

## Local changes

Three changes for an object store of many thousands of packs, as a clone
that fetches often and repacks rarely has, and a fourth for a reader that
races a refresh. The second to fourth are marked "Local change" in the
source; the first is upstream's code as it is.
`src/store_impls/dynamic/scaling_tests.rs` tests them. The fifth keeps two
doc examples from building.

- `load_index.rs`, `collect_indices_and_mtime_sorted_by_size`: the names of
  the packs in the multi-pack index go into a `HashSet`, because a `Vec`
  search compares every index file with every covered pack, about 30 s per
  scan of 28,298 index files against 15,923 covered packs. This is upstream
  commit 871bcbab73cb ("perf(gix-odb): avoid quadratic multi-pack index
  filtering") in the form of its review commit 54824095b25e, which no
  release holds yet (0.88.0 does not).
- `load_index.rs`, `load_next_index`: an index that is already loaded is
  skipped, and one call loads a batch as large as the position of its first
  load, because one index per call copies the whole index list per call,
  quadratic in the number of indices, and a refresh made the walk count the
  loaded indices again. Upstream has no equivalent.
- `prefix.rs`, `lookup_prefix`: a full-length id that is found returns
  without a refresh, because gix resolves every hexadecimal id through this
  function, so each lookup by full id rescanned the pack directory; a short
  id or a miss refreshes as before, so a new pack is still found. Upstream
  has no equivalent.
- `load_index.rs`, `load_one_index` and `load_next_index`: a reader that
  finds an index newer than its snapshot's, while it walks the indices or
  after its refresh found nothing new on disk, takes the newer snapshot,
  because otherwise an object that another handle's refresh found reads as
  missing. The skip above added orders of events with this miss; the
  published crate has it in others. Upstream has no equivalent.
- `lib.rs`, the two doc examples ("Write And Read Loose Objects" and
  "Inspect Headers Without Decoding The Object"): their fences are opened
  as `ignore`, because they include `tests/doctest.rs`, which the package
  does not ship, and the workspace's `cargo test --doc --workspace` runs a
  crate's doc examples even with `doctest = false`.

## Removing the copy

Drop the directory, its `[patch.crates-io]` entry, its workspace member and
the gix annotation in `MODULE.bazel` once a gix-odb release that gix can use
holds each of the first four changes under "Local changes".
