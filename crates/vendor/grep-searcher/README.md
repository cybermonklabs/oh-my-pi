# grep-searcher (vendored)

Vendored copy of [grep-searcher](https://github.com/BurntSushi/ripgrep/tree/master/crates/searcher)
0.1.18, the crates.io release behind ripgrep's line-oriented search. The
workspace `Cargo.toml` routes the registry dependency here through
`[patch.crates-io]`. Dual-licensed under MIT (`LICENSE-MIT`) or the Unlicense
(`UNLICENSE`).

## Why

The async shell utilities (`rg`, `grep`) search input that arrives in pieces
from readiness-driven descriptors and must not park a thread on a blocking
`io::Read`. Upstream offers `Searcher::search_reader` (blocks inside `read`)
and `Searcher::search_slice` (needs the whole input in memory), nothing that
can be fed bytes as they come.

## Local changes

- `src/searcher/push.rs`: `Searcher::search_push` and `PushSearch`, a search
  fed in chunks (`push`, then `finish`). It runs `ReadByLine` as a resumable
  state machine over the same `Core` and `LineBuffer`, so a search over chunks
  makes the sink calls `search_reader` makes over a reader that returns those
  chunks (one chunk is one `read`; without binary detection the calls do not
  depend on the chunking at all), for every setting: BOM sniffing and explicit
  encodings, binary quit/convert, context, line numbers, byte offsets,
  passthru, invert, sink stop. Multi-line searches gather the decoded input
  and run the multi-line slice search at `finish`. `PushSearch` is `Send` (it
  holds the searcher's exclusive borrow), so it can live across `.await`s in
  spawned tasks. Its tests compare chunked pushes with `search_reader` through
  a recording sink.
- `src/line_buffer.rs`: `push_fill`/`push_eof` (the body of `LineBuffer::fill`
  split so that "no more bytes yet" is not EOF) and wider visibility
  (`pub(crate)`) for the `LineBuffer` methods the push search drives.
- `src/searcher/mod.rs`, `src/lib.rs`: the `push` module and the `PushSearch`
  re-export.
- `src/searcher/core.rs`: `Core::is_line_by_line_fast` refuses the fast
  line-by-line path for a NUL line terminator (`grep -z`) whatever the matcher
  reports. Other terminators besides `\n` take that path only when the matcher
  reports the same terminator. grep-regex reports none for a regex with a text
  anchor (`^` or `$` outside multi-line mode) and keeps such a regex off the
  fast path only for `\n`; under NUL the regex ran over a buffer of many
  records, so `grep -z '[0-9]$'` selected no NUL-terminated record. The slow
  line-by-line path strips each record's terminator before matching.
- `src/region.rs` (and `pub mod region` in `src/lib.rs`): while a search
  matches in a buffer, `Core::match_by_line` and `MultiLine::run` record that
  buffer on the thread, with a number no other recording in the process has
  (`region::record`). A matcher reads it with `region::with_recorded`. omp's
  PCRE2 matcher uses it to find where a buffer's invalid UTF-8 lies once, not
  once per line or slice, and to cache the answer under the number, so a
  buffer refilled at the same address is checked again; the number is unique
  in the process because the matcher's match-data blocks, which keep such an
  answer, move between threads.
- `src/searcher/glue.rs`: after an empty match, `MultiLine::advance` steps
  past the whole character there when its bytes are valid UTF-8, where
  upstream steps one byte. Upstream hands the matcher a slice that starts
  inside the character; omp's PCRE2 matcher must search such a slice as
  invalid UTF-8, which is slower and, for `^` and `\A` at the slice start,
  gives another answer than at a character start. Both steps stay on the
  line of the empty match, so only the slices searched after it differ.
- `src/lines.rs` (and its export in `src/lib.rs`): `LineLocator` finds the
  lines that hold each match of one buffer, for matches in order, and reads
  each byte at most twice. Upstream's `MultiLine` looks back to the line
  start and on to the line end for every match, so over one line of 4 MiB
  with many matches a multi-line search took over a minute. `MultiLine` in
  `src/searcher/glue.rs` now uses a locator, and so does omp's grep scanner.
  `lines::locate` stays for the line-by-line search, which asks once per
  line, and is the reference the locator's tests compare with.
- `Cargo.toml`: `publish = false`. The crates.io `Cargo.toml.orig`, `Cargo.lock`
  and VCS metadata are dropped; `BUILD.bazel` and `rustfmt.toml` are workspace
  wiring.

Everything else is byte-identical to the 0.1.18 release.

Remove this directory and its `[patch.crates-io]` entry once grep-searcher
ships an equivalent chunk-fed search API and omp's PCRE2 matcher no longer
needs the recorded buffer.
