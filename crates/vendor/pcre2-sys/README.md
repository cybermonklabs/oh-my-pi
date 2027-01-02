# pcre2-sys (vendored)

Vendored copy of [pcre2-sys](https://github.com/BurntSushi/rust-pcre2/tree/master/pcre2-sys)
0.2.10, the crates.io release (`.crate` SHA-256
`18b9073c1a2549bd409bf4a32c94d903bb1a09bf845bc306ae148897fa0760a4`), with
PCRE2 10.50 in `upstream/` in place of the 10.46 it bundles: the signed
release, laid out by `update-pcre2`. The workspace `Cargo.toml` routes the
registry dependency here through `[patch.crates-io]`. The crate is
dual-licensed under MIT (`LICENSE-MIT`) or the Unlicense (`UNLICENSE`); the
PCRE2 sources carry PCRE2's BSD licence in their headers.

`./check-upstream` checks all of this from scratch in a temporary directory:
the crate against its checksum, `upstream/` against the signed PCRE2 10.50
tarball, and every other file against the crate.

## Why

PCRE2 10.46 reads outside the subject, and crashes on some patterns, in
searches that omp runs: the grep tool, `grep -P` and `rg -P`, the perl builtin
and the zsh `pcre` module all use it. pcre2-sys 0.2.10 is its newest release
and bundles 10.46. PCRE2 10.50 has the fixes omp needs, among them:

- 4889caf3 (GHSA-9qww-pwc4-77qq) and the three commits after it: the
  interpreter and the DFA matcher step back only inside the part of the
  subject that was checked as UTF-8.
- 431f6647: `\C` backtracking over a character read past the end of the
  subject, also on valid UTF-8 (`\C([^x]*)\1*\b` over one four-byte
  character). The JIT refuses `\C` in UTF mode, so this is the interpreter.
- c7421665: a `\K` reached through a subroutine call from a lookaround set
  the match start after its end; PCRE2 now returns an error.
- 85da36cf: the aarch64 JIT's NEON search loaded bytes before it checked for
  the end of the subject.
- The JIT fixes of PCRE2's 10.46 maintenance branch (a write outside the JIT
  frame after a `{0}` group, missed matches after repeat resets).

omp's PCRE2 matcher (`crates/xfs/src/grep/pcre.rs`) gives the JIT only
subjects that are valid UTF-8, compiled without `PCRE2_MATCH_INVALID_UTF`.
Other subjects are searched in the interpreter: the valid stretch at the
start of a search by the same code, and the rest by a second code with that
option. So the JIT's invalid-UTF mode, where the remaining JIT faults were,
never runs.

## Local changes

- `upstream/`: PCRE2 10.50, as `update-pcre2` lays out the signed release.
- `update-pcre2`: version 10.50, and the files 10.50 needs (10.47 moved
  `pcre2_jit_match.c`, `pcre2_jit_misc.c` and `pcre2_ucptables.c` to
  `_inc.h` headers and added `pcre2_compile_cgroup.c` and
  `pcre2_match_next.c`; 10.50 no longer has `pcre2_jit_neon_inc.h`).
- `src/bindings.rs` is the crate's, generated from 10.46's `pcre2.h`. From
  10.46 to 10.50, `pcre2.h` only adds functions and constants: no constant
  changes its value and no public struct changes, so every item the bindings
  declare is still right. The added items are not bound.
- `Cargo.toml`: `publish = false`, no `homepage` (the same URL as
  `repository`; cargo warns), a `[lints.clippy]` block that keeps the
  workspace's lint config off upstream code, and `deprecated = "allow"` for
  upstream's `std::usize::MAX`.
- `build.rs`: `cargo:rerun-if-changed=upstream`. Upstream's script names
  only an environment variable, so cargo would not rebuild PCRE2 after a
  change to `upstream/`.
- Dropped from the crate: `Cargo.lock`, `Cargo.toml.orig`, its `README.md`,
  `.cargo_vcs_info.json` and `.gitignore`. Added: this file,
  `check-upstream`, and the workspace wiring `BUILD.bazel` and
  `rustfmt.toml`.

Everything else is byte-identical to the 0.2.10 release.

## Updating

For a new PCRE2 release: set its version and file list in `update-pcre2`
and run it, put the signed tarball's SHA-256 in `check-upstream`, and run
`check-upstream`. Then run `cargo update -p pcre2-sys` and
`bun run gen:bazel-lock`, and the rows in
`crates/xfs/src/grep/pcre_vendored.rs`.

Remove this directory and its `[patch.crates-io]` entry once a pcre2-sys
release bundles PCRE2 10.50 or later.
