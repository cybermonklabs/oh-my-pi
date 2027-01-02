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
  declares its cfg value so `lib.rs` stays as upstream wrote it.

## Local changes

None yet.

## Removing the copy

Drop the directory, its `[patch.crates-io]` entry, its workspace member and
the gix annotation in `MODULE.bazel` once a gix-odb release that gix can use
holds every change under "Local changes".
