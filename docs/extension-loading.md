# Extension Loading (TypeScript/JavaScript Modules)

This document covers how the coding agent discovers and loads extension modules at startup. Scanned native/configured directories auto-discover `.ts` and `.js`; explicitly named files and installed-plugin manifest entries may also use `.mjs` and `.cjs`.

It does **not** cover [`gemini-extension.json` manifest extensions](./gemini-manifest-extensions.md), which are documented separately.

## What this subsystem does

Extension loading builds an ordered list of module entry files, imports the modules concurrently with Bun, then binds their factories sequentially in path order. It returns:

- loaded extension definitions
- per-path import/factory errors (without aborting the other module loads)
- a shared extension runtime object used later by `ExtensionRunner`
- prepared factories that can be rebound to a fresh session without re-evaluating the module graph

## Primary implementation files

- `src/extensibility/extensions/loader.ts` — path discovery + import/execution
- `src/extensibility/extensions/directory-resolution.ts` — shared configured/plugin manifest and directory precedence
- `src/extensibility/extensions/index.ts` — public exports
- `src/extensibility/extensions/runner.ts` — runtime/event execution after load
- `src/discovery/builtin.ts` — native auto-discovery provider for extension modules
- `src/extensibility/plugins/legacy-pi-compat.ts` — in-place module graph loading, each load's `bun:loader` tables and host-package compatibility
- `src/extensibility/plugins/bun-loader.ts` — the loader's one binding of `bun:loader`, which refuses every load on a Bun build without it
- `src/config/settings.ts` — loads merged `extensions` / `disabledExtensions` settings
- `src/sdk.ts` — session-specific discovery, prepared-factory rebinding, and live source reconciliation
- `src/discovery/omp-extension-roots.ts` — sibling capability roots from extension packages

---

## Inputs to extension loading

### 1) Auto-discovered native extension modules

`discoverExtensionPaths()` loads the `extension-module` capability with a `providers: ["native"]` filter. Foreign extension-module providers are not scanned by this loader.

Native `extension-module` discovery comes from:

- Project directory: `<cwd>/.omp/extensions`
- User directory: the active agent directory's `extensions/` (default `~/.omp/agent/extensions`)
- Native legacy/settings JSON entries: `<cwd>/.omp/settings.json#extensions` and the active agent directory's `settings.json#extensions`

The project root is the native provider's `.omp` directory (`SOURCE_PATHS.native.projectDir`), cwd-only; it does not walk ancestors. Native discovery uses its `LoadContext.agentDir` when supplied, otherwise `getAgentDir()`. With the default user config root, `omp --profile <name>` selects `~/.omp/profiles/<name>/agent/extensions`. `PI_CONFIG_DIR` changes that user config root; `PI_CODING_AGENT_DIR` overrides the agent directory only in the default profile, not named profiles. See [Profiles](./config-usage.md#profiles).

Notes:

- Native auto-discovery is currently `.omp` based.
- Legacy `.pi` is still accepted in package manifests (`pi.extensions`) and project override lookup, but `.pi/extensions` is not a native root here.

### 2) Discovered JS/TS hook factories

After native auto-discovery, `discoverAndLoadExtensions()` also appends JS/TS hook factories from the `hook` capability — any hook whose entry path is a `.ts`/`.js` file — so they load through the same module pipeline. The native provider discovers these under `<cwd>/.omp/hooks/pre|post/` and `<agentDir>/hooks/pre|post/` only; see [Hooks: native discovery location](./hooks.md#native-discovery-location) for the required `pre/`/`post/` layout.

Hook-capability loading already applies its own hook-specific disabled ids, so these paths are not additionally filtered by `disabledExtensions` extension-module names.

### 3) Installed plugin extension entries

After hook discovery, `discoverAndLoadExtensions()` appends extension entry points from enabled installed plugins via `listPackageExtensionModules()`.

Plugin extension entries come from package `omp.extensions` / `pi.extensions` manifests, including enabled feature entries.

Installed-plugin manifest resolution accepts explicit `.ts`, `.js`, `.mjs`, and `.cjs` files. For a manifest entry that names a directory, it recognizes `index.ts`, `index.js`, `index.mjs`, or `index.cjs`; extension-directory expansion uses the same four suffixes. This is broader than native and configured-directory auto-scanning, which remains limited to `.ts` and `.js`.

Installed-plugin extension directory resolution uses the directory's own
non-empty `omp.extensions` / `pi.extensions` manifest first, then a direct index,
then a sorted one-level scan. That scan skips declaration files
(`*.d.ts`, `*.d.mts`, `*.d.cts`); explicitly declared file entries are not
suffix-filtered.

#### `skills` manifest field

A plugin package may declare `omp.skills` (or, when the package has no `omp` key, legacy `pi.skills`) alongside `omp.extensions`: an array of path strings, each resolved relative to the plugin package root.

```json
{
	"name": "my-plugin",
	"omp": {
		"extensions": ["./src/main.ts"],
		"skills": ["./skills/curated", "./skills/standalone-skill"]
	}
}
```

- **Replaces, not merges**: when `skills` is present (even `[]`), it _replaces_ the conventional `<plugin>/skills` directory scan entirely for that plugin — the fallback directory is not also scanned.
- **Resolution**: each entry resolves against the plugin package root, not the caller's cwd.
- **Containment**: a resolved entry that escapes the plugin root is skipped with a warning; it never contributes skills.
- Each declared directory is scanned like a normal skills collection (`<dir>/<name>/SKILL.md`), but an entry may also point directly at an individual skill directory containing `SKILL.md` (e.g. `"./skills/standalone-skill"` with `standalone-skill/SKILL.md`) — that shape loads too.

### 4) Explicitly configured paths

After plugin extension entries, configured paths are appended and resolved.

Configured path sources in the main session startup path (`sdk.ts`):

1. CLI-provided paths (`--extension/-e`, and `--hook` is also treated as an extension path)
2. Effective settings `extensions` array (settings layers replace arrays rather than concatenate them)

Native settings files:

- User: the active agent directory's `config.yml`, with `config.yaml` as a fallback (default root `~/.omp/agent`; named profiles use `~/.omp/profiles/<name>/agent`). Agent-directory overrides follow the profile rules above.
- Project/native settings capability: `<cwd>/.omp/config.yml` and `<cwd>/.omp/settings.json`

Other enabled settings providers and `--config` overlays can also supply the
effective `extensions` value. See [Settings](./config-usage.md).

Native extension-module discovery also reads legacy JSON extension lists from:

- The active agent directory's `settings.json` (default `~/.omp/agent/settings.json`)
- `<cwd>/.omp/settings.json`

Examples:

```yaml
# ~/.omp/agent/config.yml
extensions:
   - ~/my-exts/safety.ts
   - ./local/ext-pack
```

```json
{
	"extensions": ["./.omp/extensions/my-extra"]
}
```

---

## Enable/disable controls

### Disable discovery

- CLI: `--no-extensions`
- SDK option: `disableExtensionDiscovery`

Behavior split:

- SDK: when `disableExtensionDiscovery=true`, ambient extension factories are
  excluded, while `additionalExtensionPaths` are still resolved normally
  (including package directories with `package.json#omp.extensions`).
- CLI: `--no-extensions` follows the same explicit-only contract. Explicit
  `-e/--extension` and `--hook` paths still load, and only sibling capability
  roots from explicitly named extension packages remain eligible. Project/user
  `extensions:` settings and installed OMP extension packages are excluded from
  that sibling surface.

This flag governs extension factories and OMP extension-package sibling roots;
it is not a whole-process capability-isolation switch. Skills, MCP servers,
tools, prompts, and rules owned by other discovery subsystems retain their own
enable/disable controls.

### Exact module allowlist

CLI `--trusted-extension <absolute-file>` is repeatable and loads only those
extension module files, bypassing discovery and package-directory expansion.
Paths must be absolute, existing files; symlinks are resolved before loading.
It cannot be combined with `-e`/`--extension` or `--hook`. A load failure aborts
startup rather than silently dropping an allowlisted module.

Unlike an explicit extension package directory, an allowlisted file does not
authorize sibling hooks, tools, commands, skills, rules, prompts, or MCP config.
This is still an in-process module allowlist, not a sandbox or a switch disabling
other discovery subsystems.

### Disable specific extension modules

For ambient extension modules, installed-plugin entries, and entries expanded
from configured directories, `disabledExtensions` filters by extension id format:

- `extension-module:<derivedName>`

`derivedName` is based on entry path (`getExtensionNameFromPath`), for example:

- `/x/foo.ts` -> `foo`
- `/x/bar/index.ts` -> `bar`

Example:

```yaml
disabledExtensions:
   - extension-module:foo
```

An explicitly configured file path bypasses this name filter. Explicit-only
sessions (`--no-extensions` / `disableExtensionDiscovery`) also omit the settings
disable list entirely.

`/extensions` lists every module this filter governs — native modules, installed-plugin
entries, and entries expanded from configured directories (under OMP Extension
Packages) — and toggles the same ids. Configured file paths have no row because
the list cannot disable them.

### Live source changes

In the main session, changes to `extensions` or `disabledExtensions` suspend or
resume already-loaded, settings-governed sources: their handlers, commands,
tools, renderers, shortcuts, flags, and file fallbacks stop or resume
participating. A suspended override of a built-in tool restores the native tool.
Modules are not unloaded or re-evaluated, and newly enabled modules that were
not imported at startup require a restart. Inline and caller-preloaded sources
outside the governed discovery set are left alone. Explicit-only sessions ignore
these settings changes.

### Disable specific items of other capabilities

`disabledExtensions` is not limited to extension modules. Every capability that
defines `toExtensionId` contributes ids to the same list, and loading filters
them out before the item reaches the session.

Context files use `context-file:<level>:<basename>`, where `<level>` is `user`
or `project`:

```yaml
disabledExtensions:
   - context-file:user:CLAUDE.md
```

The id carries no directory and no depth, so a `project` entry disables files of
that name at every depth the discovery walk reaches. See
[Context files](./context-files.md#disabling-a-single-context-file).

---

## Path and entry resolution

### Path normalization

For configured paths:

1. Normalize Unicode spaces and supported path shorthands (including `file://`, `@/absolute/path`, and a stray `:` before an absolute/relative path)
2. Expand `~`
3. If relative, resolve against current `cwd`
4. Reject schemes handled by the internal URL router (including `local://`); they must be resolved by their protocol handler, not treated as filesystem paths

### If configured path is a file

It is used directly as a module entry candidate. Explicit `.ts`, `.js`, `.mjs`, and `.cjs` files are supported.

### If configured path is a directory

Resolution order:

1. `package.json` in that directory with a non-empty `omp.extensions` (or legacy `pi.extensions`) array -> use declared entries
2. `index.ts`
3. `index.js`
4. Otherwise scan one level for extension entries:
   - direct `*.ts` / `*.js`
   - subdir `index.ts` / `index.js`
   - subdir `package.json` with `omp.extensions` / `pi.extensions`

Rules and constraints:

- no recursive discovery beyond one subdirectory level
- declared `extensions` manifest entries are resolved relative to that package directory
- a non-empty declared array is authoritative: convention-based index/scan fallback stays suppressed even when every declared entry is missing
- `omp` takes precedence over `pi` when both manifest objects exist
- missing or inaccessible declared entries are skipped individually, so existing entries in a partially missing manifest still load
- in `*/index.{ts,js}` pairs, TypeScript is preferred over JavaScript
- symlinks are treated as eligible files/directories

### Ignore behavior differs by source

- Native auto-discovery (`discoverExtensionModulePaths` in discovery helpers) uses native glob with `gitignore: true` and `hidden: false`.
- Explicit configured directory scanning in `loader.ts` uses `readdir` rules and does **not** apply gitignore filtering.

---

## Load order and precedence

`discoverAndLoadExtensions()` composes `discoverExtensionPaths()` and `loadExtensions()`.
`discoverExtensionPaths()` returns one `{ path, scope }` entry per extension source,
`loadExtensions()` takes such entries, and each prepared extension keeps its
entry's `scope`. The SDK normally discovers entries first and can reuse
imported/prepared factories for child sessions, which receive each entry with its scope.

The scope says where discovery found the source:

- `project`: the project's own native module or hook, a hook of its `.claude/hooks/pre/`, `.claude/hooks/post/` or `.codex/hooks/`, or a plugin installed at project scope.
- `user`: a native module or hook of the agent directory, a hook of `hooks/pre/` or `hooks/post/` under Claude's user directory (`~/.claude` by default) or of `~/.codex/hooks/`, a plugin installed at user scope, or a hook of a plugin loaded with `--plugin-dir`.
- `explicit`: a path given with `--extension`, `additionalExtensionPaths` or the `extensions` setting, or a hook of such a package root.
- `inline`: a factory the host passes in code.

A hook of another provider's directory keeps that directory's level. Of the
`claude` provider's hook directories, every `.ts`/`.js` file loads; of the
`codex` provider's, only `pre-<tool>.{ts,js}` and `post-<tool>.{ts,js}` files.

`loadExtensions()`, `importExtensionModule()` and the `preloadedExtensionPaths` of the
SDK and of the task executor (`runSubprocess`) also take a bare path string, which they
read as an `explicit` entry. A prepared extension given to `bindPreparedExtensions()`,
in `preloadedPreparedExtensions` (SDK or task executor) or in the SDK's
`preloadedExtensions` without a `scope` is read as `explicit` too.

Order:

1. Native auto-discovered modules
2. Discovered JS/TS hook factories
3. Installed plugin extension entries
4. Explicit configured paths (in provided order)

In `sdk.ts`, configured order is:

1. CLI additional paths
2. Settings `extensions`

De-duplication:

- by real file: a symlink and its target are one entry; a missing path keeps its absolute spelling
- the first entry keeps its position and path; later duplicates add no entry
- a file found first at project level and again at another level takes that level's scope, so a project module also passed with `--extension` is `explicit`

Implication: if the same module path is both auto-discovered and explicitly configured, it is loaded once at the first position (auto-discovered stage).

Module evaluation runs concurrently, so top-level module side effects have no
path-order guarantee. Factory invocation and registration remain sequential in
the discovered order.

---

## Module import and factory contract

Each candidate path is loaded via `loadLegacyPiModule()` (`src/extensibility/plugins/legacy-pi-compat.ts`):

- the entry's real path is resolved, then dynamically imported with a per-context key. Tagged files use `?mtime=<rank>`, and all other context-owned source files use `?omp-context=<rank>`. The loader uses filesystem-path specifiers without the Windows extended-length prefix, not `file://` URLs, whose query strings Bun ignores. The same rank applies to extension-owned relative imports, package `imports` aliases (`#alias/*`) and extension-local dependencies. Default reloads therefore read graph edits in the same process. Host copies of pi packages and the TypeBox shim stay untagged unless an own relative or `#imports` path admits the host file
- extensions load only on Oh My Pi's own Bun build, whose `bun:loader` builtin serves each load's modules from that load's table (`src/extensibility/plugins/bun-loader.ts`). On a Bun build without `bun:loader`, or without one of its capabilities (`keyed-load`, `load-require`, `user-load-hooks`, `compile-commonjs`, `module-wrapper`, `plain-load`, `call-site`, `owned-load`, `plain-record`, `key-split`, `mixed-form`, `commonjs-answer`, `own-hooks`), every extension load throws an error that names each missing capability. A build that advertises `call-site` without its `runText` step is refused by the name `call-site`. Owned operations apply child effects at the native operation point; a later callback throw neither replays nor rolls them back. Old consumers refuse new Bun by missing `resolve-origin`; new consumers refuse old Bun by missing `owned-load`.
- Bun runs an ES graph file's own text under its key, or a user `file` `onLoad` hook's contents where one decided the load: the loader edits no specifier, binding or statement of it. The one addition to an ES graph file's text is the `export {};` line that [Contexts and reload](#contexts-and-reload) describes for a file that an import makes an ES module and a `require` makes CommonJS. Imports, `import.meta.require`, the ES module's `require`, `node:module` and the owned `process.getBuiltinModule` calls reach the load through its table, after the user's `onResolve` and `onLoad` hooks, which see each graph import's own specifier and plain importer, and each graph file's plain path, as natively. Bun gives the table each request's own mode, `require` or `import`, so a package's `require` and `import` conditions each resolve as natively, also when a user hook resolves other modules while a `require` is in progress
- an entry whose path, or realpath, contains `?` is refused before the import, with an error that names the path and says Bun cannot load a module from such a path (`src/extensibility/module-path.ts`): Bun reads the path cut at the `?`, whatever the specifier's form. Paths with `#`, `%`, a space or `'` load and reload. Non-source modules (JSON, WASM, assets) are left to Bun's own loaders, where the limit applies. A relative specifier that spells a `?` starts a query, as in any ESM loader. The hooks, custom-commands and share-script loaders make the same check as the entry's
- a load's table, and for a graph file's plain-path record the realm's plain table, maps legacy pi-package specifiers (`@mariozechner/*`, `@earendil-works/*`) and bare `@sinclair/typebox` to the host copies, for static imports, literal and computed `import()` and owned `require()` alike. Code outside every load keeps the loader's process-wide specifier shim, which Bun skips for the requests those tables route. Legacy Pi package-root imports resolve through compat shims: catalog symbols that moved to `@oh-my-pi/pi-catalog/models` (`calculateCost`, `modelsAreEqual`, `getBundledProviders`, plus `getModel`/`getModels` aliases) are re-exported by the legacy pi-ai shim (`src/extensibility/legacy-pi-ai-shim.ts`), and legacy `@oh-my-pi/pi-coding-agent` imports — including `DefaultResourceLoader` — resolve to the compat loader in `src/extensibility/legacy-pi-coding-agent-shim.ts`
- graph-owned CommonJS modules are CommonJS records that the load's table answers synchronously (`commonjs-answer`), one record whichever request comes first: a `require` gets `module.exports`, and an import gets the namespace that native Bun 1.4.5 gives the file, apart from the non-enumerable getter that [Differences from native Bun](#differences-from-native-bun) describes. With no `__esModule` marker, `default` is the whole `module.exports`, and each other own string name is a named export: exports that Bun can walk (an ordinary object whose own properties are all data properties, none an array index) give every own data property, enumerable or not, `constructor` included; any other exports give each own name but `constructor`, read through its getter (`undefined` if the getter throws), and leave out a non-enumerable accessor that has no getter. A Proxy is read through its `get` trap. With a truthy `__esModule` data marker, exports that Bun cannot walk give only their enumerable names, `__esModule` is not exported, and `default` is the exports' own `default`, or the whole `module.exports` when they have none; a nearest `package.json` with `"type": "module"` makes Bun ignore the marker. A file that native Bun parses as empty has no exports. The per-context evaluator preserves cycles and `require`/import identity. Required host ESM shims are prepared before synchronous evaluation. No generated facade files or AST named-export reconstruction are needed
- bundled host modules use Bun's native object loader. Modules exporting `theme` add a thin ESM binding bridge so the existing `theme` import follows host assignments synchronously without replacing the UI's change listener
- package `imports` and `exports` patterns prefer the longest prefix before `*`, then the longest complete pattern; exact matches take precedence and excluded targets never fall back to broader patterns
- a key that one object of a `package.json` spells twice keeps its first value, as in Bun's own manifest reader, for `main`, `exports`, `imports`, `type` and every other field
- owned requires apply Bun's child-record effects during the operation, not after the loader callback returns. Caller `paths`, including an empty array, select the native resolved file before a table key is admitted; a different graph file uses that load's key, while a file outside the graph stays native. A pending-require diagnostic names the requested key even though a live load's `onLoad` hooks receive the plain file path. A virtual module registered before a table answers keeps that virtual record; registering one later does not replace a key the load already made
- factory is selected by `getExtensionFactory(module)`: the module itself if it is a function, otherwise `module.default`
- factory must be a function (`ExtensionFactory`) and may return `void` or a promise; loading awaits it before continuing to the next path

If export is not a function, that path fails with a structured error and loading continues.

### Contexts and reload

- Custom tools use `loadLegacyPiModule()` with `reload: false`. Repeated or concurrent calls reuse one context, graph walk and entry import per canonical entry, under `?omp-context=<rank>`. The canonical entry is its real path, so symlink aliases reuse the same context. Each session still calls the tool factory with its own API.
- Within each context, imports, re-exports and owned `require()` calls share one source record per graph file. Different canonical entries and default reloads use separate source records, including shared helpers and package dependencies.
- A graph CommonJS file's key in `require.cache` decides each later reach of the file in its context, as Bun's own entry decides Bun's. While the key holds the context's module, or code has put that module back, every reach reuses it. When code has put another module or value there, a `require` gets that entry's `exports` and runs nothing; an import gets another module's too, and replaces a value that is no module with a new module, as Bun's import does. When the key is empty at the next import or `require`, the body runs again under that key, with the load's `require` and the load's records of its other files; the context never puts its earlier module back.
- A graph file can be ES for an import and CommonJS for a `require`: a `.cjs` or `.cts` file without module syntax, or a `.jsx` or `.tsx` file in a type-module package with a `"use strict"` directive or a live `require`, `__dirname` or `__filename` reference. Each load keeps the ES record its walk assigns that file, including when the file is edited before its first lazy reach after entry settlement. Host and owned requires get its namespace, imports get the same record, and a second load's key for a file outside its graph re-exports that record through its own namespace. A deciding user `onLoad` hook is the exception: Bun serves that hook's answer unchanged, with the kind Bun gives it. Otherwise the loader checks the text it serves at that reach and appends one `export {};` line after its last line only when Bun's require or import would make that text CommonJS under some package `type`, or when the loader's own parser cannot read text that Bun parses, including for imports while user code holds a `Bun.plugin` registration. Without that line Bun can compile the file as CommonJS, creating a second record beside the load's ES record. The line is the only text the loader adds to an ES graph file's own text; it adds no name, runs nothing and moves none of the original text's positions. The loader/native-child rows compare error positions, graph-file frames and function text for newline and comment endings, inline source maps, CRLF, a byte order mark, a hashbang, TypeScript and the listed JSX classification branches. Text that Bun cannot parse with the added line is supplied without it, so Bun reports its own error: text Bun cannot parse at all, and a top-level `return`, which Bun refuses only in an ES module.
- A graph file can be CommonJS for an import and ES for a `require`: a `.mjs` or `.mts` file in a `type: commonjs` package or with a CommonJS signal (a `"use strict"` directive, or a live `require`, `__dirname` or `__filename` reference), and a typeless `.cjs` or `.cts` file with a `"use strict"` directive and `import.meta`. Such a file that an import reaches is CommonJS for every reach in that load: one record and one run of its body, whichever reach comes first. Native Bun gives that record too once its import has run; its `require` before any import, and its import while user code holds a `Bun.plugin` registration, give an ES module.
- Unless a user `file` `onLoad` hook decides the load, a file the walk holds as ES stays ES when an edit before its first lazy reach after entry settlement would make Bun's `require` or import run it as CommonJS, including a kind-open file whose own syntax does not decide its kind and a `.mjs`, `.mts`, `.jsx` or `.tsx` file whose kind Bun's import decides by other rules than its `require`. Native Bun can run the edited file as CommonJS on one or both reaches; the load keeps it ES on both. A `module.exports` write then throws `ReferenceError: module is not defined`, as native Bun does for the same text with an ES export, and later reaches rethrow that error without another evaluation.
- A default reload reads edited source without replacing the entry's `reload: false` context. Default reloads re-evaluate reached package graph files and add separate records.
- Each context keeps an immutable graph, module kinds, own/dependency classification and start rank. A process-wide counter assigns the rank before graph preparation.
- One copy of the loader owns every context in a JavaScript realm (the main thread, or one Worker). A source-link install can evaluate a second copy of `legacy-pi-compat.ts`, its `src/` file, beside the host bundle's copy. The first copy to evaluate claims a `globalThis` slot under `Symbol.for("omp.legacyPiLoader.owner")`, and a later copy passes each `loadLegacyPiModule()`, `installLegacyPiSpecifierShim()` and `ensureGraphCommonJsRequireRegistered()` call to it before doing any work of its own. Both copies therefore use one rank counter, one `reload: false` memo, one set of contexts, their `bun:loader` tables and one specifier shim, and the five `__ompLegacyPi*` global bridges keep the first copy's functions. Each copy keeps its own parse and resolution caches.

### Keys and diagnostics

- Tagged records use `?mtime=<rank>`. All other context-owned source records use `?omp-context=<rank>`, with the same rank. Builtin adapters use `?omp-node-module=<rank>`. Until a load's entry import settles, an ES graph file that no longer holds the text the load's walk read, or can no longer be read, runs that text. Otherwise Bun reads each ES graph file itself, and one that can no longer be read fails its import with Bun's own read error.
- Context keys appear in `require.cache` and `import.meta.url`. For a file that Bun runs as code, they also appear in Bun's stack frames and `sourceURL`, including generated CommonJS frames, as the importing file that a `ResolveMessage` names (its `imported from …` or `Require stack` text, `referrer` and `requireStack`), and in the `position.file` of a `BuildMessage` from Bun's own parse. Every other Bun message names a file as native Bun's does: a read error names the path that Bun reads, and a message about an asset that Bun does not run as code, such as a JSON or TOML file, names its plain path or the specifier that the import wrote. Graph CommonJS `require.cache` views hide ES records.
- In a load's `require.cache` views, those of its graph CommonJS files' `require` and the `cache` of a `createRequire` result that the load binds, the plain path that `require.resolve` gives for a graph CommonJS file of the load names the load's key of that file for a read, an `in` test, a descriptor, a write and a delete, while `Object.keys` lists the key. A delete by that path empties only the calling load's key, since each load keeps its own record of the file, where native Bun, with one record per file, runs the file again for every caller; a sweep of the listed keys reaches every load's key. The `createRequire` view hides nothing: it lists ES records too, and a delete of one evicts it, as Bun's own cache does.
- Physical `__filename`, `__dirname` and `fileURLToPath(import.meta.url)` results stay unchanged. Bare, relative, `#imports`, package-self, `import.meta.resolve` and `createRequire(import.meta.url)` resolution keep their physical bases.

### Discovery and `require` ownership

- Only relative or `#imports` paths from the entry make graph files extension-own. Package-name, absolute-path and `file:`-URL reaches alone make graph files package dependencies, including workspace packages. A package-name reach does not cancel an independent own path. Classification uses graph edges, not `node_modules` placement, and does not depend on traversal order.
- Borrowed `require` calls resolve from their exporting file and retain the path to that exporter.
- Literal imports, re-exports, `import()` and recognized direct/`.call`/`.apply` require calls discover source files. Discovery includes own-base `createRequire` results and exported graph require functions.
- Required CommonJS package files join the graph when their require paths lead back to graph files, including across package roots. A foreign-base `createRequire` adds no discovery edge. Computed-only, hidden, `eval` and generated reaches discover no new target.
- Owned require functions include CommonJS wrapper require, Bun's available ESM require, `import.meta.require` and results of bound `createRequire` factories. Calls to known graph targets keep the function's originating context. This includes stored, passed, exported, returned, indirect and computed calls, including calls from generated code. Computed `import()` of an already-known graph target also keeps the context. Other targets keep native resolution and identity.
- The loader preserves statically referenced and captured require bindings. It does not give eval-only code a require binding that Bun would not supply.
- `createRequire` acquisitions bind through literal static imports/re-exports, literal or computed `import()`, and owned require calls for `node:module` or `module`. They also bind through `process.getBuiltinModule` with literal or computed arguments.
- Recognized process sources are global `process`, `globalThis.process` and the default `node:process` export. Dot access, destructuring and computed getter reads are recognized. Single-assignment `const`, `let` and `var` aliases of these process sources and getter values are included.
- Each recognized source, getter, `require` function and factory is also recognized inside TypeScript `as`, `satisfies`, `!`, `<T>` and instantiation expressions, which erase at run time. A parameter that shadows it, or an alias that a second write replaces, stays unrecognized, wrapped or not.
- Bound factories return owned require functions with either the file's base or a foreign base. Fresh factories acquired by generated code or opaque outside code remain native. The loader neither patches global `Module.createRequire` nor infers a function's defining record from a call stack.

### Host files, unowned selection and native preloads

- Host-file identity follows the running host's actual resolutions and package real paths after symlinks. A separate same-name package at another real path is not a host file. Host native records remain independent, and host plain paths stay native.
- A relative or `#imports` own path can admit a host file under that context's key. Once admitted, every reach within that context uses its contextual record. A context with no own path uses the host's native record, including relative reaches from a package dependency.
- Unowned calls first respect existing bindings, native preloads and the ES package-dependency plain-record exception described below. Otherwise they select the prepared in-flight context tagging the target with the smallest rank. Without such a tagger, they select the earliest-started prepared retained context holding the target, including `reload: false` contexts.
- Selection materializes only that context's record, without another host-only evaluation: the realm's plain table names the record's key to Bun before any user `onLoad` hook runs, so an unowned import and an unowned `require` of the plain path get that one record, and the user's hooks run as often as natively, for that key. Graphs remain private until preparation succeeds. A later preparation can change which context wins subsequent unowned calls, while earlier holders retain their records.
- A call through a `require` function that a context owns, whose target is not a file of that context's graph, gets what a `require` of the target's plain path from code that no context owns gets: the selected context's record where a kept context holds the file, else Bun's own record of the target. An import in a context file's own text whose target is not a file of that context's graph gets Bun's own record of the target, never another context's. That record belongs to the importing file: where a kept context holds the target, an unowned import or `require` of its plain path, before or after, still gets the selected context's record.
- The ES package-dependency exception uses one independent plain-path record with native, unowned require capabilities. It also applies to absolute-path-only and `file:`-URL-only reaches, and without an in-flight tagger. It adds one separately counted plain evaluation if that record is absent.
- A user's command or script can load an extension file natively by plain path before a load reaches it. The context never adopts that native record. The extension can still reach it through an existing holder and that holder's original imports and require bindings. This can add a native evaluation outside context evaluations.
- Native host evaluations count separately once per file version, without counting the same preload twice. These are separate counts, not a fixed process-wide evaluation ceiling.

### First ES-own transitions

- The first ES-own transition removes the plain `require.cache` key, except canonical host native records, reserved ES package-dependency records and qualifying CommonJS records.
- A CommonJS record qualifies only when the file's own facts do not establish ES kind. A walk must also have held the file as CommonJS.
- An earlier CommonJS-own join is not an ES-own transition. An ES namespace does not qualify as an ordinary CommonJS record. Existing holders keep removed records.

### Preparation/evaluation failures and top-level `await`

- If preparation fails before entry import, joined callers receive that error and the failed context is not retained. A later `reload: false` call starts a new context, rank and graph walk.
- An entry that does not exist when the walk reads it gives Bun's own not-found error at its import, and its context is not retained either: once the file is written, a later `reload: false` call loads it, as a native import does.
- Read errors for resolved graph files fail preparation, except missing-file errors.
- Once entry import starts, initialization failures follow the same Bun version's native cache behavior. On Bun 1.4.5, a CommonJS body that throws under a `require` runs again on the next `require`; when an import of the file's key or an unowned import of its plain path, not an import of another load's key for it, ran it, the context keeps the error, and every later import and `require` of that file in the context that would run its body throws it instead; another module under the file's key, or for a `require` any other value there, answers in its place. An ES initialization failure stays cached. Failed attempts count separately from completed evaluations.
- CommonJS primitive exports, late mutations/reassignments, partial cycle exports and `module.loaded` match native Bun for ES-import and require entry. ES live bindings, cycles, default/no-default shape and `__esModule` interop follow native Bun.
- After entry settlement, a first lazy reach reads disk, then later reaches reuse its record.
- An owned require during pending top-level await gets Bun's native refusal without a second evaluation. After settlement, it gets the context's record.

### Native assets

- A typed import gets the file's own asset, including `text`, `file` and `json`, under the load's key for it: a graph file's own key in the load, and any other file's `?mtime=<rank>` in a default load or `?omp-context=<rank>` in a `reload: false` load. So each file has one asset of each type in a load, a default reload reads the edited file, each `reload: false` load keeps its own asset, and a repeated call of its entry gets that asset again. Asset reaches do not add code-discovery edges.
- Static attributes and runtime import options preserve native values, unsupported-type errors and getter order.
- A file outside the load's graph whose real path holds `?` gets no key: each reach of it gets Bun's own resolution and loading.
- A typed import of a graph file's plain path from code outside every load gets the file's own asset under the key of the load that the realm's plain table selects for that path.

### Differences from native Bun

Apart from their keys and per-context records, graph files load as native Bun 1.4.5 loads them, with three differences:

- **The `require` of a graph CommonJS file.** Its prototype is a private object of its load, not Bun's own `require` prototype. That object inherits from Bun's prototype and holds the `cache` getter, so `require.cache` is a live view of Bun's cache that hides the keys of ES modules. A write or a delete through the view changes Bun's cache for CommonJS entries, so `delete require.cache[require.resolve(pkg)]; require(pkg)` loads the package again. An extension that clears and restores `require.cache` therefore cannot evict Oh My Pi's own ES modules. Everything else of that `require` is native: its own property names and their descriptors, its `name` and `length`, and its `Function.prototype.toString` result; the function is not a Proxy.
- **A non-enumerable getter in CommonJS exports.** In a CommonJS file whose `module.exports` has no `__esModule` marker, an own getter that is not enumerable stays a named export. Its value is what the getter returns when the loader builds the namespace, or `undefined` if the getter throws, and no import throws. Native Bun 1.4.5 leaves such a getter out, so a static named import of it fails there with `SyntaxError: Export named '<name>' not found`; under the loader the import loads, and a namespace import or `import()` lists the name too. The rest of that namespace follows native Bun: the `default` export, an own `constructor` left out of exports that Bun cannot walk, a non-enumerable data property kept, and every other name and value. A file whose exports carry the marker follows native Bun in full, and a Proxy as `module.exports` is read through its `get` trap, as native Bun reads it.
- **The `module` field of a package with no `exports` map.** For a package whose `package.json` has no `exports` map and has both `module` and `main`, a static `import` or an `import()` with a literal specifier of the package root, in a graph file, loads the `module` target, where native Bun 1.4.5 loads `main`. When the `module` file does not exist, it loads `main`, as native Bun does. A computed `import()`, `require`, `require.resolve`, `createRequire`, `import.meta.resolve`, a subpath and a package with an `exports` map resolve as native Bun resolves them.

The `import.meta` of a graph CommonJS file that reads it is an `ImportMeta` object that Bun itself creates. Compared with native Bun 1.4.5, it showed no difference in Proxy detection (`util.types.isProxy`) or in inspection (default `Bun.inspect`, default `util.inspect`, and `util.inspect` with `showProxy: true`), so it has no Proxy-detection or inspection cost.

---

## Failure handling and isolation

### During loading

Per extension path, import and factory failures are captured as `{ path, error }`
and do not stop other paths from loading. A failed factory's changes to the shared
pending provider-registration queue are rolled back. Discovery itself is not
covered by this per-module error result: unexpected filesystem or plugin
enumeration errors can reject path collection before imports begin.

Imports and file-backed factory calls run under `withHostGuard()`: load-time
`process.exit` / `process.reallyExit` calls throw `ExtensionExitError`, and stdin
listeners plus paused/raw input state are restored to their pre-load snapshot. This protects host startup, not arbitrary runtime extension code.

Common cases:

- import failure / missing file
- invalid factory export (non-function)
- exception thrown while executing factory

### Restricted children and revival

Restricted task/eval children rebind the parent's already-imported extension
factories to their own session. Hooks and providers remain available without
ambient extension discovery. Extension tools cannot widen the restricted tool
set or replace built-ins, including through late registration. New extension
paths, loaded parent-bound instances, and additional inline factories remain
excluded.

Revived children inherit the current owning session's extension roots and
prepared factories, not extension authority from a saved transcript. Cold
discovery without prepared factories respects the owner's explicit-only or
merged roots.

Extension factories still execute host code when rebound; tool restrictions are
not an extension sandbox. Existing per-module load-failure handling is unchanged.

### Runtime isolation model

- Extensions are **not sandboxed** (same process/runtime).
- They share one `EventBus` and one `ExtensionRuntime` instance.
- During load, runtime action methods intentionally throw `ExtensionRuntimeNotInitializedError`; action wiring happens later in `ExtensionRunner.initialize()`.

### After loading

When events run through `ExtensionRunner`, handler exceptions are caught and
emitted as extension errors instead of crashing the runner loop. Most dispatched
handlers have a 30-second budget; `session_shutdown` handlers run concurrently
with a 2-second budget. `tool_call` uses
`extensionHandlers.toolCallTimeoutMs` (default 30,000 ms), pauses that budget while
waiting for extension UI dialogs, and fails closed on an error or timeout.
Raw detached callbacks remain outside this isolation; use the managed timers
described in [Extensions](./extensions.md#background-work-ctxsetinterval--ctxsettimeout).

---

## Minimal user/project layout examples

### User-level

```text
~/.omp/agent/
  config.yml
  extensions/
    guardrails.ts
    audit/
      index.ts
```

### Project-level

```text
<repo>/
  .omp/
    settings.json
    extensions/
      checks/
        package.json
      lint-gates.ts
```

`checks/package.json`:

```json
{
	"omp": {
		"extensions": ["./src/check-a.ts", "./src/check-b.js"]
	}
}
```

Legacy manifest key still accepted:

```json
{
	"pi": {
		"extensions": ["./index.ts"]
	}
}
```
