# jaq-std (vendored)

Vendored copy of [jaq-std 3.0.3](https://crates.io/crates/jaq-std/3.0.3), licensed under MIT. The workspace's `[patch.crates-io]` routes `pi-builtins` and `jaq-json` through this copy.

## Local changes

- `src/regex.rs`: a capture group's character offset counts from the start of its match. jaq-std 3.0.3 maps every group with one cursor that only moves forward, but groups come in number order, and a group of an earlier repetition can start before a later-numbered group (`"ab" | match("((a)|(b))+")`: group 2 is the `a` of the first repetition). The cursor then ran past the end, and `regex.rs:108` panicked on `unwrap()`; the `jq` builtin printed `jq: internal error` after the outputs it had already written. The cursor now maps only match starts, which never decrease.
- `Cargo.toml` and `BUILD.bazel`: workspace build wiring. The original crate's tests are omitted; the rest of its source is unchanged.

Remove this fork when jaq-std maps group offsets in any order (jaq's `jaq-std/src/regex.rs` still has the forward-only cursor at 01mf02/jaq 4995e17b), or when the builtin moves to upstream oh-my-pi's Oniguruma copy (d1a5b7c4797).
