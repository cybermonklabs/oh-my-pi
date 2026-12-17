# portable-pty (vendored)

Vendored copy of [portable-pty 0.9.0](https://crates.io/crates/portable-pty/0.9.0), the latest
release, from [wezterm](https://github.com/wezterm/wezterm/tree/main/pty). Licensed under MIT
(`LICENSE.md`). The workspace `Cargo.toml` routes the registry dependency here through
`[patch.crates-io]`.

## Why

`UnixSlavePty::spawn_command` runs `close_random_fds()` in its `pre_exec` hook, and that closed
every descriptor above 2, the close-on-exec pipe std uses to send a failed exec's errno back to
the parent included. When the exec failed (a script whose `#!` interpreter is missing, ETXTBSY and
so on), the forked child aborted with `fatal runtime error: assertion failed:
output.write(&bytes).is_ok(), aborting` on the terminal, and the parent read EOF from the pipe as
a successful exec, so `spawn_command` returned `Ok` for a child that died of SIGABRT. Where the
kernel hands cores to a handler, that child is dumped first, a copy of the whole host process, and
its exit arrives seconds to minutes later. Upstream:
[wezterm#7893](https://github.com/wezterm/wezterm/issues/7893), fix proposed in
[wezterm#8493](https://github.com/wezterm/wezterm/pull/8493).

## Local changes

- `src/unix.rs`: `close_random_fds()` sets `FD_CLOEXEC` on each descriptor above 2 instead of
  closing it, the change wezterm#8493 makes. A successful exec still closes them all, so nothing
  more reaches the child; a failed exec reports its error, and `spawn_command` returns it.
- `Cargo.toml`: `publish = false`, the clippy lints off as for the other vendored crates, and the
  examples and dev-dependencies dropped. `BUILD.bazel` and `rustfmt.toml` are workspace wiring.
  The crates.io `Cargo.toml.orig`, `Cargo.lock`, `examples/` and VCS metadata are not copied.

Everything else is byte-identical to the 0.9.0 release.

Remove this directory and its `[patch.crates-io]` entry once a portable-pty release carries the fix.
