# LSP configuration in OMP

This guide explains how to configure language servers for the OMP coding agent.

Source of truth in code:

- Server config type: `packages/coding-agent/src/lsp/types.ts` (`ServerConfig`)
- Config loader: `packages/coding-agent/src/lsp/config.ts`
- Built-in server definitions: `packages/coding-agent/src/lsp/defaults.json`

## Auto-detection

OMP starts from the built-in server definitions, applies config overrides, then keeps enabled servers that meet both conditions:

1. The current working directory contains at least one of the server's `rootMarkers`.
2. The server binary is available — checked in supported project-local bin directories first (for example `node_modules/.bin/`, Python virtual environments, Ruby binstubs, and project `bin/` for Go), then `$PATH`. A `command` containing a path separator is used as written and never joined onto a project bin directory. With `lsp.localBinaries: false`, only `$PATH` is searched.

Root-marker detection at startup is cwd-only; it does not search parent directories. Wildcard markers such as `*.cabal` match entries directly inside the cwd and do not recurse. No configuration is required for common setups; see [`defaults.json`](../packages/coding-agent/src/lsp/defaults.json) for the full built-in set.

When the server's directory holds a Python virtual environment (`.venv/` or `venv/` with a `pyvenv.cfg`), the server starts with it activated: `VIRTUAL_ENV` points at it and its `bin/` (`Scripts\` on Windows) leads `PATH`. Python servers such as pyright then resolve the project's installed packages without any `venvPath` setting.

### Biome targets and diagnostic lifetime

Biome resolves each target's ancestor `biome.json` or `biome.jsonc` before OMP selects a cached adapter.
A nested `root: false` configuration uses its enclosing root.
Biome itself resolves nested settings, `extends`, project/type rules and plugins. OMP does not replace the configured rules.
Targets outside the session use their own project, not the session's project.
A target with no `biome.json` or `biome.jsonc` from its real path up to the filesystem root gets no Biome result: no scan starts, and no Biome diagnostics or "diagnostics incomplete" note appear for it.
A target whose nearest configuration is `root: false` with no root configuration above it, or whose project has no resolvable Biome executable, receives an incomplete outcome without starting a scan.

Executable lookup retains the operator's `lsp.localBinaries` policy.
Local installations are eligible only inside the trusted session directory.
Outside projects use `$PATH` only. An explicitly configured executable path remains authoritative.
`biome lint` keeps the configured CLI arguments, except the built-in `lsp-proxy` mode; `biome format` takes only its configuration and formatter options from them (see the Biome run notes below).
Relative `--config-path` values resolve from the session directory.

The custom-linter cache retains at most 128 reusable adapters.
Each request holds a lease through its actual completion, including abort cleanup.
Capacity eviction and factory replacement retire busy adapters without cancelling their requests; disposal waits for their last lease.
Retired adapters remain owned until disposal settles.
An explicit workspace reload instead disposes all adapters owned by that session directory immediately and joins cleanup already in progress, including retired adapters.
If any disposal fails, reload still joins every matching cleanup before reporting the failure.
The retention bound is not a limit on active requests and does not guarantee a native-memory bound.

All automatic and explicit Biome diagnostic requests share one native scan slot within an OMP process.
Worker-thread subagents route their requests to the main thread's scheduler and share that slot.
Pending requests for the same target state share an attempt, but each consumer can cancel independently.
A changed target state supersedes requests made earlier, even when their target reads finish later.
Completed results and active dependency/configuration snapshots are not reused for later requests.
Queued cancellation starts no process.
When an active scan loses its last consumer, OMP cancels its native descendants and joins cleanup before admitting another scan.
Tool aborts and deadlines also own work deferred after a mutation returns.
Session changes, disposal, RPC disconnect and handled process shutdown cancel owned work.
The supported cleanup budget is five seconds. Unobserved cleanup remains incomplete and prevents another native scan.
A Biome run stops the same way whether its caller aborts it, its timeout ends it or its memory cap ends it: OMP records its processes before signalling them, and the run's exit counts as confirmed only once each of those processes is seen gone.
A Biome run whose caller stopped waiting stays owned by its adapter, with its process-exit kill and adapter lease, until its process tree's exit is confirmed, also while the run goes on for another request that shares it. Requests that share a Biome scan start one run, which goes at its spawn to the adapter of the earliest request still waiting then, by request number: the main thread numbers a request before the request reads its target, a main-thread request when it is made and a subagent's request when it reaches the main thread, so a request that stops waiting before the spawn, while the scan still queues or while it reads the target before it starts Biome, leaves no run to its adapter.
Disposing the adapter, including a workspace reload, returns at most 4.5 s after it starts: within that time it waits for the adapter's requests to end and for that exit. A tree still unconfirmed then is logged, stays owned until it exits or OMP exits, and the adapter lists it as unresolved.
A subagent's Biome lint and `biome format` run on the main thread, with the subagent's client's time and memory limits and the server's arguments as the subagent's client got them, which the main thread reads as the subagent would, and the main thread keeps each run's process-exit kill until its tree's exit is confirmed. The format runs in the subagent's environment, `BIOME_CONFIG_PATH` included, as it is when the subagent makes the request: each of the format's runs on the main thread takes a copy made then, so a change to the subagent's environment after the request does not reach them. A lint, on either thread, runs in the main thread's environment as Biome starts. The main thread's list of subagent runs holds a run until then: from its start when it went to the subagent's request at its spawn, and from when the subagent's caller stops waiting when it went to a main-thread request, whose client lists it until then. A subagent's lint shares a scan with a main-thread lint as two main-thread lints do. When the subagent's caller stops waiting before that exit, also while the run goes on for another request that shares it, the main thread answers the request at once with the run: the subagent's caller gets the cancellation then. A main-thread caller that leaves a scan that goes on for another request also gets the cancellation at once; a main-thread caller that was the run's last waits for the stop, and gets the cancellation once the tree's exit is confirmed or `cleanup is still pending` at the 4.5 s deadline. The subagent's adapter lists the run as unresolved, once however many of its requests left it and in the state the main thread gives it, and keeps its lease until the main thread confirms the exit. A run's state is `running` from its spawn, also after its callers stopped waiting, until a stop's 4.5 s cleanup deadline passes with its exit unconfirmed, and `pending` from then until that exit is confirmed. When the link to the main thread delivers nothing for longer than 4.5 s, that answer can reach the subagent after its adapter's disposal returned; the adapter lists the run from when the answer arrives, and the answer writes nothing: a format result that reaches a request after its caller stopped waiting is not taken. When the link closes before the main thread answers, the subagent's adapter keeps its lease until OMP exits, as for a run whose exit cannot be observed, and lists no run, since it knows none; the subagent's later requests fail at once.
On Linux OMP's exit ends a Biome run through the native walk of the tree under the run's subreaper, as the stop does, so it also reaches a process that started a new session and so left the run's process group. The walk's snapshot of the tree is not proven complete: a process it does not find gets only the signal to the run's process group, which follows the walk, so it survives once it has left that group. Without a native process handle for the run, OMP's exit signals only the run's process group. A stop that can open no handle for the run while the run's first process has not exited, or whose walk of the tree fails, leaves the run's exit unconfirmed; a run that ends by itself is confirmed by its first process's exit, with or without a handle.
The memory cap also counts a process whose main thread exited while its other threads run on, where OMP can open a process file descriptor for it (`pidfd_open`); without one, the watch takes such a process for exited once its main thread exited, and stops counting it. Its watch samples a run's tree until the tree's exit is confirmed, also after the run's caller stopped waiting, or until the cap stops the run, whichever comes first: once the cap has stopped the run the watch samples no more, and the run's exit counts as confirmed only once each process the stop recorded is seen gone.
OMP formats a file with Biome in one of two ways. Through standard input, `biome format` reads the content from standard input and writes the formatted content to standard output (`--stdin-file-path` names the file for Biome's configuration), so Biome writes no file and the write-through writes the result. Otherwise OMP formats as the base did: it writes the content to the file (after a format through standard input that could not stand, a file that still holds the content is not written again), runs `biome format --write` with the server's `args` and the file, and takes the file read back when Biome exits 0 within its bounds, else the content as written; Biome writes the file itself, and the write-through commits that result as the base committed it. OMP formats through standard input only while all of the following hold, and takes the base's way for that format as soon as one does not:

- Every argument in the server's `args` is an option of Biome's `format` from 2.1.2 to 2.5.15 that only chooses the configuration or sets how Biome formats, parses or ignores content, with its value (`--config-path`, `--indent-style`, `--javascript-formatter-quote-style`, `--json-formatter-indent-width`, `--vcs-use-ignore-file`, `--files-max-size` and the like), or `--staged`, `--changed` or `--since` with its value. Any other argument, such as `--write`, a reporter, `--skip-parse-errors`, a log or help option, a `--` or a path, and an option without its value (it ends `args`, or an option follows it) take the base's way, with every argument as it stands.
- The file holds the content to format, as the write-through wrote it there. OMP takes one snapshot of the file as the format begins, where the base wrote the content (for a subagent's format, the subagent's thread takes it before it sends the format to the main thread): the path's own device, inode and change time, and a link's target; the device, inode, size, and modification and change times of the file it names; and a hash of the file's bytes. The snapshot stays the same from then to after the last of these runs: a save, an atomic save (also one of the same text), a move, a removal or a link at the path pointed elsewhere takes the base's way. Every write of the content on the base's way reads the snapshot again first. While it is unchanged, the content is written, as the base wrote it over a file that held other content; once it changed, the file was saved, moved or removed after the base's write, and `format --write` formats what the file holds in place without the content written over it, as the base's `format --write` formatted a save made after its write. A caller that formats content the file does not hold takes the base's way, which writes the content to the file first.
- The content does not start with a byte-order mark. The base's result was the file read back with `Bun.file().text()`, which drops a leading mark, after `format --write` exited 0, and the content as written otherwise; content with a mark takes the base's way.
- The file's path is absolute and normalized (no `.` or `..` component, no doubled or trailing separator) and holds no backslash. OMP names the file as the base's format named it to Biome, without normalizing it: a relative path is joined to the client's directory, and an absolute path stays as it is. The system resolves a `..` after a link from the link's target, so `link/../a.ts` can name another file than its normalized spelling `a.ts`: such a path takes the base's way, with the path as given. Biome 2.4.0 to 2.5.0 print a file name into the check's report as it is, where a backslash can read as another name (`a\b.ts` as `a`, a backspace and `.ts`), so the check would name no change for the file. Every Windows path holds a backslash, so on Windows every format takes the base's way.
- `biome --version` prints Biome's version line `Version: <version>` alone (blank lines aside), naming 2.1.2 or later: of the versions checked, 2.0.0 to 2.1.1 format a file `.gitignore` excludes under `vcs.useIgnoreFile` through standard input, 2.0.0 to 2.0.6 skip a nested `root: false` configuration there, and 2.0.0 skips a matching override, which `format --write` applies; Biome 1 was not checked. OMP asks the first time a format runs the command's executable file, once for the formats that start together, and keeps the answer for that file by its real path, device, inode, size, and modification and change times, asking again once any of them changes; a probe that fails leaves no answer. A format that waits on another format's probe stops waiting when its own caller cancels, and the probe goes on for the format that started it.
- Biome's check of the file, `biome format --reporter=json` on the file without `--write`, with the options above and `--staged`, `--changed` and `--since`, exits 0 or 1 within its bounds, its output is read whole and is Biome's JSON report, and every diagnostic in the report is a format's. A file Biome cannot parse, a file it cannot read, an option or a configuration it cannot read, and a report that is not JSON take the base's way: Biome 2.4.0 to 2.5.0 print a file name that holds a quote, a tab or a line break into the report as it is. So does a report that names the same file (the same device and inode) by another name, such as its real path, another link to it or a hard link, as when Git selects that name under `--staged`: Biome formats the file with the configuration for that name, which an override for one of the names can make differ. So does a report that names a file OMP cannot find once the check ended, such as a staged link moved or removed after the check, through which the base's `format --write` could have formatted the file. OMP takes a snapshot of each other file the report names, as of the file itself, and a file among them that changed by the last run takes the base's way.
- Biome's format of the content through standard input exits 0 within its bounds, its output is read whole, and that output keeps every character other than printable ASCII and ASCII layout (space, tab, line breaks), in order, and is empty only for blank content. Of the releases checked, 1.9.4 to 2.2.7 drop a zero-width joiner, a variation selector or a combining mark there, 1.9.4 to 2.5.0 print a control character or U+FEFF as U+FFFD, 2.4.0 prints nothing (biomejs/biome#9095, fixed in 2.4.1), and every release turns a no-break space, a form feed or a line separator between tokens into layout, all while exiting 0; such content takes the base's way, which formats it.
- Biome's check of the file, run again after that format, names the change again: Git's selection (`--staged`, `--changed`, `--since`) can change between the runs.
- Every file Biome 2.1.2 to 2.5.15 can read as configuration for the file keeps the key it had before the first of these runs until after the last (its device, inode, size, and modification and change times, or its absence), and each directory and link the system visits to reach these files and the file keeps its device and inode, and a link its change time and target too, links followed wherever they point, also a link to a directory that a configuration link reaches: a configuration saved, created, removed or renamed during the runs, also one put back, and a link on the way pointed elsewhere and back, take the base's way. The files, from Biome's sources (lines of 2.5.15): `biome.json`, `biome.jsonc` and, from 2.4.0, `.biome.json` and `.biome.jsonc` (`biome_fs/src/fs.rs:24-25`) in the client's directory, the file's directory, their real paths and each directory above them, where Biome searches up from its working directory for the root configuration and down the file's path for nested ones (`biome_service/src/configuration.rs:297-347`, `biome_service/src/workspace/scanner.rs:441-524`); the file `--config-path` or `BIOME_CONFIG_PATH` names, and those names in it as a directory (`biome_cli/src/cli_options.rs:27-31`, `configuration.rs:360-433`); those names in the user's configuration directory, `$XDG_CONFIG_HOME/biome` or `~/.config/biome` (`~/Library/Application Support/biome` on macOS), which Biome reads from 2.4.0 when it finds no project configuration (`configuration.rs:338-344`, `biome_fs/src/fs.rs:237-243`); `.editorconfig`, `.gitignore` and `.ignore` in those directories (`configuration.rs:448-485`, `biome_fs/src/path.rs:161`); Git's `info/exclude`, also through a `.git` file's `gitdir:` and that directory's `commondir` (`biome_service/src/workspace/server.rs:353-400`); the manifests Biome's scan reads on the way to the file, `package.json`, `tsconfig.json`, `jsconfig.json`, `turbo.json` and `pnpm-workspace.yaml` (`path.rs:146-153`); and on Linux, where each run starts under a Bun subreaper in the client's directory, the `bunfig.toml` and `.env` files Bun reads there (`.env`, `.env.local`, and `.env.<mode>` and `.env.<mode>.local` for `development`, `production`, `test` and `NODE_ENV`), whose variables reach Biome where its environment lacks them, and the files that the `tsconfig.json` and `jsconfig.json` of the directories above extend. A configuration whose decoded content holds a property `extends` or `plugins` at any depth (also one whose name is written with escapes, as `"\u0065xtends"`, which Biome reads as `extends`), one that sets `vcs.root`, one that Bun cannot parse, `--vcs-root` in `args`, a `tsconfig.json` or `jsconfig.json` that extends a package, and a `.env` or `bunfig.toml` that names `BIOME_CONFIG_PATH`, `XDG_CONFIG_HOME` or `HOME` while the format's environment lacks it can make Biome read a file outside these, so they take the base's way. A configuration created and removed again during the runs, absent before the first and after the last, is not seen: a directory's key is its identity, not its listing, since a directory's modification time changes with every file added to it, and shared directories such as the home directory and `/tmp` change all the time. With `--staged`, `--changed` or `--since`, Biome's check also reads the configuration and ignore files in the directory of each other file Git selects; OMP does not key these: they configure only the files under that directory, never this file, and each check reads them again.
- The command's executable file is the same file after the last of these runs as before the first (the same real path, device, inode, size, and modification and change times), also when the check names no change: an install or an update of Biome that replaces or rewrites it during these runs, or a link the command names that points at another file, takes the base's way. OMP keys the command's file by the path the launch runs, without normalizing it, so a `..` after a link names the file the system runs.

Through standard input, Biome formats only a file its check names a change for, as the base's `format --write` changed only such a file; a file the report names no change for stays as its caller wrote it. Biome does not choose files that way for content on standard input: 2.5.15 formats a file over `files.maxSize` there, the releases checked from 2.1.2 (2.4.0 aside, which prints nothing) format one whose size equals it, and none applies `--staged`, `--changed` or `--since`, with which Biome processes the files Git selects in place of the file named. With those options the base's `format --write` wrote the files Git selected, not the file the write names unless Git selected it; through standard input OMP writes no file but that one, and formats it only when Git selects it. From 2.1.2 to 2.5.15 the check chose the files `format --write` changed for `files.maxSize` (whose note on the file is not an error), `--files-max-size`, `files.includes`, `formatter.includes`, a disabled formatter, an override, a nested configuration, `.gitignore` under `vcs.useIgnoreFile`, `--staged`, `--changed` and `--since`, and it wrote nothing. OMP formats the content once and takes that output, as `format --write` wrote its output. A format of content that needs a change runs Biome three times (the check, the format through standard input and the check again), one of content that needs none once (the check), and the first format of an executable file adds `--version`; the base ran `format --write` once. `BIOME_CONFIG_PATH` in OMP's environment reaches every run, as it reached `format --write`: with Biome 2.5.15 all read the configuration it names. The runs of a format through standard input share one copy of OMP's environment made as they begin, so a change to OMP's environment during the format reaches none of them. A launcher whose own file stays the same while it runs another Biome (npm's launcher with another `BIOME_BINARY`) keeps the version its file got.
Biome's result through standard input that arrives after the write stopped, because its caller cancelled or its 5 s budget ran out, is not written: the stop already wrote the content as its caller gave it, and the file may have been saved since. Nor is it written, also when it is the content as written, when the file's snapshot is no longer the one its format took as it began, or the file cannot be read: the file was saved since, also by renaming a new file with the same text over it, or renamed, removed, made unreadable, or reached through a link pointed elsewhere. The file stays as it is, the write returns the content it wrote, language servers get the text the file holds when it can be read, the write tool sets a shebang's execute bits from that text, and the result reports the format as failed. A file saved while a format through standard input ran keeps the save also when that format then cannot stand: OMP does not take the base's way over it. When that format cannot stand and the file still holds the content, OMP runs `format --write` on it without writing the content again: a save made after OMP's read of the file is the text Biome formats in place, as a save made after the base's write and before Biome read the file was. OMP reads the snapshot again just before the write, so a save between that read and the write is lost, as a save was just before the base's own final write: after `format --write` and its read of the file, the base wrote the formatted content to the file by path again. A formatted write that fails is tried once more by path, as the base's was, and a second failure is reported. A stop that comes while the formatted content is being written waits for that write to land and does not write again. The check compares the file's text decoded as UTF-8, as a batch's write-through reads it, so other bytes that decode to the same text count as the write's own. A save made after the write-through's own write and before the format starts takes the base's way: the base's format wrote the content over it, and so does OMP's. A result another formatter produced is written without this check, also when Biome is configured for the file after that formatter, and so is a result Biome's `format --write` wrote. On the base's way the result is the base's: with `formatter.formatWithErrors`, Biome writes its format of a file with a parse error and exits non-zero, so the result is the content as written while the file holds Biome's format.
Two changes OMP makes to `args` for every Biome run, as the base did, come first: a value after `--config-path` resolves from the session directory (see above) even when it is an option, so Biome finds no configuration there; and a literal `lsp-proxy` is dropped wherever it stands, also as an option's value, which leaves that option with no value, or makes the argument after it the option's value.
A launcher or wrapper that changes Biome's standard output can get its change written into the file through standard input. The version probe, the check's JSON report, the output check and the comparison of the executable file send some such launchers the base's way, not all. Cases found so far that pass them: a launcher that prints a line of its own, such as a banner, only on a format of standard input; one that prints a blank line or a line break around Biome's output, which the version line and the JSON report allow; one that takes its own line off the content before Biome formats it and prints it again on a format of standard input; one whose `--version` names another Biome than the one it runs; one that runs another Biome while its own file stays the same; one that prints its own output on one format only, such as its first format of content, whose printable ASCII passes the output check above; and one that writes files itself, the formatted file included, since only a Biome that runs as invoked writes nothing.
The check and the format through standard input pass `--log-level=none`, which also overrides `BIOME_LOG_LEVEL`: Biome writes its own logs to standard output, where those runs write their report and the formatted content. A log option in `args`, such as `--log-level`, `--log-file` or `--log-path`, takes the base's way, which passes it to `format --write` as the base did; OMP does not use that run's standard output.
`biome lint` passes `args` on to Biome as the base did, a `--log-level` and help options included: with `--log-level=info` or `--log-level=debug`, or a help option, Biome prints its logs or its usage text to standard output, where the lint reads its report, so the lint fails, as it does when `BIOME_LOG_LEVEL` is `info` or `debug` with Biome 2.4.0 or later (earlier releases ignore that variable).
Deferred edit/write diagnostics keep their session-change callback while the tool session is live, including across generation resets.
Disposing the tool session removes that callback. Releasing an advisor's edit/write slate does the same; the metadata-only advisor tool-name probe registers none.

On RPC stdin EOF, OMP cancels the session's current native Biome requests without invalidating their diagnostic reports, and waits for them at most 4.5 s.
A diagnostic outcome that settles before final session disposal keeps successful servers' findings and Biome's cancellation reason; requests started after that cancellation use a fresh request signal.
The input drain covers command admission, not model turns: final session disposal aborts a running turn, drops undelivered late reports, and cancels remaining native work, waiting for it at most 4.5 s.
A request still pending after that wait, such as one held by a stalled filesystem read, starts no native work once it resumes, and the adapters keep each native run it already started until that run's exit is confirmed.

Serialization limits concurrency, not the memory one full-rule scan needs.
Separate OMP processes can still scan concurrently, and a resource kill remains an incomplete diagnostic outcome.

## Config file locations

OMP merges LSP config from multiple sources, lowest to highest precedence:

| Precedence | Location                                                                                                     |
| ---------: | ------------------------------------------------------------------------------------------------------------ |
|     Lowest | `~/lsp.json`, `~/.lsp.json`, `~/lsp.yaml`, `~/.lsp.yaml`, `~/lsp.yml`, `~/.lsp.yml`                          |
|            | Plugin LSP configs (marketplace / `--plugin-dir` roots)                                                      |
|            | User config dir: active native agent directory (`~/.omp/agent/lsp.*`)                       |
|            | Cwd config dir: `<cwd>/.omp/lsp.*`                                                              |
|    Highest | Cwd root: `<cwd>/lsp.*` and `<cwd>/.lsp.*`                                                                   |

Each location accepts `.json`, `.yaml`, and `.yml`, including hidden variants. When multiple variants coexist in one location, precedence from highest to lowest is `lsp.json`, `.lsp.json`, `lsp.yaml`, `.lsp.yaml`, `lsp.yml`, `.lsp.yml`. All readable variants are merged; this is not a first-file-only search.

Merging is shallow per server: a higher-precedence server object overrides only its top-level fields, but object-valued fields such as `settings`, `initOptions`, `capabilities`, and `workspaceReadyTimings` replace the lower value as a whole rather than deep-merging it. Servers absent from override files remain at built-in defaults.

The native user config directory is the active agent directory: it follows `PI_CONFIG_DIR`, active profiles, and, in the default profile, `PI_CODING_AGENT_DIR`; `~/.omp/agent/lsp.json` is the default-profile spelling.

**Recommended locations:**

- User-wide preferences → active native agent directory's `lsp.json`
- Project-specific overrides → `<cwd>/.omp/lsp.json`

> **Note:** There is no separate configured-server mode: built-in defaults, partial overrides, and new custom servers all pass through the same root-marker/binary/`disabled` filter. A config that only sets `idleTimeoutMs` leaves server selection unchanged.

### Ignoring project sources

For repositories you don't trust to run code as you, set these in your user config (project settings cannot set them):

- `lsp.projectConfig: false` — load only user-level LSP config: the cwd files, cwd config dirs, and project-scoped plugins are skipped.
- `lsp.localBinaries: false` — resolve server binaries from `$PATH` only, never from project-local bin directories.
- `lsp.workspaceDiagnostics: false` — refuse `diagnostics` with `file: "*"`, which runs the project's own checkers (`cargo check`, `npx tsc --noEmit`, `go build`, `pyright`) and with them project-controlled build scripts and config.

Servers still open the project's files, and some load project code by design (for example `typescript-language-server` uses the workspace's `node_modules/typescript`).

Config is cached per cwd and operator source policy. After changing LSP files, root markers, or installed binaries, call the `lsp` tool with `action: "reload", file: "*"` (or omit `file`). This rereads configuration, stops obsolete LSP clients, and clears custom linter adapters after joining their cleanup.

## File shape

Both JSON and YAML are accepted. The top-level object can use either a `servers` wrapper key or a flat map directly:

```json
{
  "servers": {
    "server-name": { ... }
  },
  "idleTimeoutMs": 300000
}
```

or (flat, without the `servers` wrapper):

```json
{
  "server-name": { ... },
  "idleTimeoutMs": 300000
}
```

Top-level keys:

- `servers` — map of server name to `ServerConfig` (optional wrapper; flat form is equivalent)
- `idleTimeoutMs` — shut down idle language servers after this many milliseconds; defaults to `900000` (15 minutes) when omitted; zero or negative disables idle shutdown

Do not mix wrapped and flat server entries: when `servers` is an object, sibling keys other than `idleTimeoutMs` are not treated as servers.

## ServerConfig fields

| Field                   | Type       | Required for a new server | Description                                                                                                                                              |
| ----------------------- | ---------- | ------------------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`               | `string`   |                       yes | Binary name (resolved through local bins / PATH) or absolute path                                                                                        |
| `args`                  | `string[]` |                        no | Arguments passed to the binary                                                                                                                           |
| `fileTypes`             | `string[]` |                       yes | Extensions or basenames, for example `[".ts", ".tsx", "Dockerfile"]`; case-insensitive, with or without a leading dot                                    |
| `languageId`            | `string`   |                        no | LSP language id sent in `textDocument/didOpen`; inferred from the file path when omitted                                                                 |
| `rootMarkers`           | `string[]` |                       yes | Files/directories indicating a project root; one-level wildcard patterns such as `*.cabal` are supported                                                 |
| `initOptions`           | `object`   |                        no | Sent as `initializationOptions` during the LSP handshake                                                                                                 |
| `settings`              | `object`   |                        no | Pushed via `workspace/didChangeConfiguration`                                                                                                            |
| `disabled`              | `boolean`  |                        no | Set `true` to disable this server                                                                                                                        |
| `warmupTimeoutMs`       | `number`   |                        no | Warmup initialize timeout in milliseconds (default 5000; built-in marksman uses 2000)                                                                    |
| `isLinter`              | `boolean`  |                        no | Dedicated linter/formatter: fallback for single-server actions; `rename_file` queries all matching LSP servers; preferred for `formatOnWrite`            |
| `watchFiles`            | `boolean`  |                        no | Advertise `workspace/didChangeWatchedFiles` dynamic registration: omp watches the files the server registers and the server runs no watcher of its own. On by default; set `false` to keep a server's own watcher. A shared (mux) server keeps the setting of the session that started it; sessions that later reuse it get its watching either way |
| `capabilities`          | `object`   |                        no | Opt-in server-specific features; see [Capabilities](#capabilities)                                                                                       |
| `workspaceReadyTimings` | `object`   |                        no | Advanced rust-analyzer workspace-readiness timing overrides; see below                                                                                   |

The required fields may be omitted from an override of a built-in server because they are inherited before validation. A genuinely new server normally needs all three. `resolvedCommand` and `createClient` are runtime-owned fields and must not be configured.

For plugin-compatible definitions, `initializationOptions` is accepted when `initOptions` is not an object. `extensionToLanguage` can supply `fileTypes` from its keys and defaults missing `rootMarkers` to `["."]`; its values do not set per-extension language IDs. Marketplace entries can provide an inline `lspServers` map or a config-file path contained within the plugin root.

### Capabilities

The `capabilities` object enables optional server-specific features that OMP supports on a per-server basis:

```json
{
	"capabilities": {
		"flycheck": true,
		"ssr": true,
		"expandMacro": true,
		"runnables": true,
		"relatedTests": true
	}
}
```

All fields are boolean and optional. They are currently used by `rust-analyzer`.

### Advanced rust-analyzer readiness timings

`workspaceReadyTimings` tunes rust-analyzer's workspace-ready polling:

```json
{
	"servers": {
		"rust-analyzer": {
			"workspaceReadyTimings": {
				"timeoutMs": 30000,
				"pollMs": 250,
				"settleMs": 2000,
				"statusRequestTimeoutMs": 2000
			}
		}
	}
}
```

All four fields are optional millisecond values. Defaults are `timeoutMs: 5000`, `pollMs: 100`, `settleMs: 2000`, and `statusRequestTimeoutMs: 1000`. This is an advanced tuning surface; normal configurations should use the defaults.

## Common recipes

### Override a built-in server's settings

Partial overrides are merged onto the built-in defaults. You only need to specify the fields you want to change.

```json
{
	"servers": {
		"typescript-language-server": {
			"args": ["--stdio", "--log-level", "4"]
		}
	}
}
```

```yaml
servers:
   gopls:
      settings:
         gopls:
            gofumpt: false
            staticcheck: false
```

### Disable a built-in server

```json
{
	"servers": {
		"eslint": {
			"disabled": true
		}
	}
}
```

### Register a custom server

New native-format servers require non-empty `command`, `fileTypes`, and `rootMarkers`. Invalid new definitions are ignored with a warning; invalid overrides retain the previous server definition. An unreadable file or invalid JSON/YAML is ignored; the loader continues with the remaining sources.

```json
{
	"servers": {
		"my-lsp": {
			"command": "my-lsp-server",
			"args": ["--stdio"],
			"fileTypes": [".xyz"],
			"rootMarkers": [".xyz-project", ".git"]
		}
	}
}
```

### Set a global idle timeout

Shut down language servers that have been inactive for more than five minutes:

```json
{
	"idleTimeoutMs": 300000
}
```

### Disable a server for one project, keep it globally

Place the override in `<project>/.omp/lsp.json`:

```json
{
	"servers": {
		"pylsp": {
			"disabled": true
		}
	}
}
```

The user-level config in `~/.omp/agent/lsp.json` is unaffected; pylsp is only suppressed in this project.

## Built-in server list

The following servers ship in `defaults.json` and are eligible for auto-detection:

| Server key                    | Language(s)                   | Binary                            |
| ----------------------------- | ----------------------------- | --------------------------------- |
| `rust-analyzer`               | Rust                          | `rust-analyzer`                   |
| `clangd`                      | C, C++, ObjC, CUDA            | `clangd`                          |
| `zls`                         | Zig                           | `zls`                             |
| `gopls`                       | Go                            | `gopls`                           |
| `typescript-language-server`  | TypeScript, JavaScript (≤ 6)  | `typescript-language-server`      |
| `typescript-native`           | TypeScript, JavaScript (7+)   | `tsc --lsp --stdio`               |
| `denols`                      | TypeScript, JavaScript (Deno) | `deno`                            |
| `biome`                       | TS/JS/JSON/CSS (linter)       | `biome`                           |
| `eslint`                      | TS/JS/Vue/Svelte (linter)     | `vscode-eslint-language-server`   |
| `vscode-html-language-server` | HTML                          | `vscode-html-language-server`     |
| `vscode-css-language-server`  | CSS, SCSS, Less               | `vscode-css-language-server`      |
| `vscode-json-language-server` | JSON                          | `vscode-json-language-server`     |
| `tailwindcss`                 | HTML, CSS, TS/JS              | `tailwindcss-language-server`     |
| `svelte`                      | Svelte                        | `svelteserver`                    |
| `vue-language-server`         | Vue                           | `vue-language-server`             |
| `astro`                       | Astro                         | `astro-ls`                        |
| `pyright`                     | Python                        | `pyright-langserver`              |
| `basedpyright`                | Python                        | `basedpyright-langserver`         |
| `pylsp`                       | Python                        | `pylsp`                           |
| `ty`                          | Python                        | `ty`                              |
| `ruff`                        | Python (linter)               | `ruff`                            |
| `jdtls`                       | Java                          | `jdtls`                           |
| `kotlin-lsp`                  | Kotlin                        | `kotlin-lsp`                      |
| `metals`                      | Scala                         | `metals`                          |
| `hls`                         | Haskell                       | `haskell-language-server-wrapper` |
| `ocamllsp`                    | OCaml                         | `ocamllsp`                        |
| `elixirls`                    | Elixir                        | `elixir-ls`                       |
| `expert`                      | Elixir                        | `expert`                          |
| `erlangls`                    | Erlang                        | `erlang_ls`                       |
| `gleam`                       | Gleam                         | `gleam`                           |
| `solargraph`                  | Ruby                          | `solargraph`                      |
| `ruby-lsp`                    | Ruby                          | `ruby-lsp`                        |
| `rubocop`                     | Ruby (linter)                 | `rubocop`                         |
| `bashls`                      | Bash, Zsh                     | `bash-language-server`            |
| `lua-language-server`         | Lua                           | `lua-language-server`             |
| `intelephense`                | PHP                           | `intelephense`                    |
| `phpactor`                    | PHP                           | `phpactor`                        |
| `omnisharp`                   | C#                            | `omnisharp`                       |
| `yamlls`                      | YAML                          | `yaml-language-server`            |
| `terraformls`                 | Terraform                     | `terraform-ls`                    |
| `dockerls`                    | Dockerfile                    | `docker-langserver`               |
| `helm-ls`                     | Helm                          | `helm_ls`                         |
| `nixd`                        | Nix                           | `nixd`                            |
| `nil`                         | Nix                           | `nil`                             |
| `ols`                         | Odin                          | `ols`                             |
| `dartls`                      | Dart                          | `dart`                            |
| `marksman`                    | Markdown                      | `marksman`                        |
| `texlab`                      | LaTeX                         | `texlab`                          |
| `graphql`                     | GraphQL                       | `graphql-lsp`                     |
| `prismals`                    | Prisma                        | `prisma-language-server`          |
| `vimls`                       | Vim script                    | `vim-language-server`             |
| `emmet-language-server`       | HTML, CSS, JSX                | `emmet-language-server`           |
| `sourcekit-lsp`               | Swift                         | `sourcekit-lsp`                   |
| `swiftlint`                   | Swift (linter)                | `swiftlint`                       |
| `tlaplus`                     | TLA+                          | `tlapm_lsp`                       |

Only one TypeScript server is kept per project: when the resolved `tsc` belongs to a TypeScript install without `lib/tsserver.js` (TypeScript 7+), or reports version 7+ from an install without an npm `package.json` (such as nixpkgs), `typescript-native` wins and `typescript-language-server` is dropped; otherwise `typescript-native` is dropped because older `tsc` rejects `--lsp`.
