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
`biome lint` keeps the configured CLI arguments, except the built-in `lsp-proxy` mode, `--log-level` and help options; `biome format` takes only `--config-path` from them (see the Biome run notes below).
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
A Biome run whose caller stopped waiting stays owned by its adapter, with its process-exit kill and adapter lease, until its process tree's exit is confirmed, also while the run goes on for another request that shares it. Requests that share a Biome scan start one run, which goes at its spawn to the adapter of the earliest request still waiting then, so a request that stops waiting before the spawn, while the scan still queues or while it reads the target before it starts Biome, leaves no run to its adapter.
Disposing the adapter, including a workspace reload, returns at most 4.5 s after it starts: within that time it waits for the adapter's requests to end and for that exit. A tree still unconfirmed then is logged, stays owned until it exits or OMP exits, and the adapter lists it as unresolved.
A subagent's Biome lint and `biome format` run on the main thread, with the subagent's client's time and memory limits, and the main thread keeps each run's process-exit kill until its tree's exit is confirmed. The main thread's list of subagent runs holds a run until then: from its start when it went to the subagent's request at its spawn, and from when the subagent's caller stops waiting when it went to a main-thread request, whose client lists it until then. When the subagent's caller stops waiting before that exit, also while the run goes on for another request that shares it, the subagent's adapter lists the run as unresolved and keeps its lease until the main thread confirms the exit.
On Linux OMP's exit ends a Biome run through the native walk of the tree under the run's subreaper, as the stop does, so it also reaches a process that started a new session and so left the run's process group. The walk's snapshot of the tree is not proven complete: a process it does not find gets only the signal to the run's process group, which follows the walk, so it survives once it has left that group. Without a native process handle for the run, only the run's process group is signalled, and the run's exit stays unconfirmed.
The memory cap also counts a process whose main thread exited while its other threads run on. Its watch samples a run's tree until the tree's exit is confirmed, also after the run's caller stopped waiting, or until the cap stops the run, whichever comes first: once the cap has stopped the run the watch samples no more, and the run's exit counts as confirmed only once each process the stop recorded is seen gone.
`biome format` reads the content from standard input and writes the formatted content to standard output (`--stdin-file-path` names the file for Biome's configuration), so neither OMP nor Biome writes the file while it formats: a format that fails, that a bound ends or that its caller aborts leaves the file as its caller wrote it. Biome does not apply `files.maxSize` to content it reads this way. A format whose output read fails part way returns the content as its caller wrote it.
`biome format` runs only with Biome 2.1.2 or later, which `biome --version` tells OMP before each format: of the versions checked, 2.0.0 to 2.1.1 format a file `.gitignore` excludes under `vcs.useIgnoreFile` through standard input, 2.0.0 to 2.0.6 skip a nested `root: false` configuration there, and 2.0.0 skips a matching override, while `format --write` applies all three. With an earlier Biome, or a command whose `--version` prints anything other than Biome's version line `Version: <version>` alone (blank lines aside), the content stays as its caller wrote it and OMP logs a warning once per command and version: a launcher that prints a line of its own to standard output could print it into the formatted content too. A launcher that prints its own output only when it formats is not detected, and printable ASCII it adds passes the check below. OMP asks `biome --version` again after the format and takes the output only when it names the version it named before; otherwise the content stays as its caller wrote it and OMP logs a warning. The command opens its executable anew for each run, so an executable replaced between the first `--version` and the format (a retargeted link, a launcher's `BIOME_BINARY`) would format as another Biome, or as a launcher that prints a line of its own. A replacement undone within the format, before the second `--version`, is not detected. Biome 1, which was not checked, is earlier too. Biome gets the content without a leading byte-order mark, and the formatted content gets the mark back. OMP takes Biome's output only when it keeps every character other than printable ASCII and ASCII layout (space, tab, line breaks), in order, and is empty only for blank content; otherwise the content stays as its caller wrote it, and OMP logs a warning. Of the Biome versions checked (1.9.4, 2.0.0, 2.0.6, 2.1.0 to 2.1.4, 2.2.7, 2.3.15, 2.4.0, 2.4.15, 2.5.0 and 2.5.15), some break this for content on standard input while exiting 0: 1.9.4 to 2.2.7 drop a zero-width joiner, a variation selector or a combining mark, 1.9.4 to 2.5.0 print a control character as U+FFFD, and 2.4.0 prints nothing, so those versions leave such content unformatted. A format that turns other whitespace in code, such as a no-break space, into a space is refused the same way.
Of the server's `args`, `biome format` takes only `--config-path`: other arguments can make Biome write files (`--write`, a path after `--`) or print other text where the formatted content goes (a help option).
Every Biome lint and format passes `--log-level=none`, which also overrides `BIOME_LOG_LEVEL`, and a `--log-level` in the server's `args` is dropped: Biome writes its own logs to standard output, where `biome format` writes the formatted content and `biome lint` its report. Biome's logs are therefore off for these runs, also logs a `--log-file` or `--log-path` in `args` would send to a file.
`biome lint` also drops help options in `args` (`--help`, `--help=<value>`, or a group of short options holding `h`, such as `-h` or `-hV`): Biome prints its usage text to standard output for them, in place of the report.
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
