# Custom Tools

Custom tools are model-callable functions that plug into the same tool execution pipeline as built-in tools.

A custom tool is a TypeScript/JavaScript module that exports a factory. The factory receives a host API (`CustomToolAPI`) and returns one tool or an array of tools.

## What this is (and is not)

- **Custom tool**: callable by the model during a turn (`execute` + parameter schema).
- **Extension**: lifecycle/event framework that can register tools and intercept/modify events.
- **Hook**: legacy event-driven interceptor API loaded through the extension runner.
- **Skill**: static guidance/context package, not executable tool code.

If you need the model to call code directly, use a custom tool.

## Integration paths in current code

There are two active integration styles:

1. **SDK-provided custom tools** (`options.customTools`)
   - Converted to extension tool definitions and adapted into the session registry.
   - Unrestricted sessions auto-enable them unless the effective definition is hidden/default-inactive.
   - In a restricted session (`restrictToolNames: true`), SDK-provided custom tools are excluded unless `allowRestrictedCustomTools: true`; opted-in tools are active only when their names also appear in `toolNames`.

2. **Filesystem-discovered modules** (`discoverCustomToolPaths` / `loadCustomTools`)
   - Unrestricted session bootstrap discovers and loads config/provider/plugin tool modules, then registers them through a generated extension.
   - These functions and the combined `discoverAndLoadCustomTools` helper are also library APIs in `packages/coding-agent/src/extensibility/custom-tools/loader.ts`.
   - Subagents can reuse `preloadedCustomToolPaths` to skip discovery, but factories are rebound to each session's own API.

```text
Model tool call flow

LLM tool call
   │
   ▼
Tool registry (built-ins + registered custom definitions)
   │
   ▼
CustomTool.execute(toolCallId, params, onUpdate, ctx, signal)
   │
   ├─ onUpdate(...)  -> streamed partial result
   └─ return result  -> final tool content/details
```

## Discovery locations (loader API)

`discoverAndLoadCustomTools(configuredPaths, cwd, builtInToolNames, pushPendingAction?, agentDir?)` merges:

1. Capability providers (`toolCapability`), including:
   - Native OMP config (`<agentDir>/tools`, default `~/.omp/agent/tools`; `.omp/tools`)
   - Claude config (`<Claude config dir>/tools`, default `~/.claude/tools`; `.claude/tools`)
   - Codex config (`~/.codex/tools`, `.codex/tools`)
   - OMP package roots and Claude marketplace plugins
2. Enabled installed plugin manifests (user `~/.omp/plugins` and the active project `.omp/plugins` registry via the plugin loader; project packages shadow same-named user packages)
3. Explicit configured paths passed to the loader

### Important behavior

- Foreign user directories are opt-in via `enabledProviders` (for example `"claude"` or `"codex"`); project directories remain discoverable unless the whole provider is disabled. `CLAUDE_CONFIG_DIR` also opts in the Claude user source.
- Native user discovery follows the active profile and the supplied `agentDir`.
- Duplicate resolved paths are deduplicated by discovery; `loadCustomTools` itself loads the supplied path list.
- Filesystem tool name conflicts are rejected against the supplied built-in names and already-loaded custom tools. Configured paths are appended, not name overrides.
- Invalid factory results are reported per array entry; valid entries from the same factory can still load. Import/factory failures are collected in `errors` without stopping later modules.
- Automatic tool-directory scans discover `.ts` and `.js` modules; native OMP discovery also checks immediate subdirectories for `index.ts`. Executable discovery excludes `.d.ts` and filters out metadata and scripts before tool-name deduplication. Declarative metadata such as `.md` and `.json` remains available to capability consumers but is not loaded as executable tools.
- `.mjs` and `.cjs` modules can be loaded through explicitly configured paths or declared plugin tool entries, but the tool-directory scans above do not discover them automatically. Explicitly configured `.md` or `.json` paths still produce a load error.
- Relative configured paths are resolved from `cwd`; `~` is expanded.

## Module contract

A custom tool module must export a function (default export preferred):

```ts
import type { CustomToolFactory } from "@oh-my-pi/pi-coding-agent";

const factory: CustomToolFactory = pi => ({
	name: "repo_stats",
	label: "Repo Stats",
	description: "Counts tracked TypeScript files",
	parameters: pi.zod.object({
		glob: pi.zod.string().optional(),
	}),

	async execute(toolCallId, params, onUpdate, ctx, signal) {
		onUpdate?.({
			content: [{ type: "text", text: "Scanning files..." }],
			details: { phase: "scan" },
		});

		const result = await pi.exec("git", ["ls-files", params.glob ?? "**/*.ts"], { signal, cwd: pi.cwd });
		if (result.killed) {
			throw new Error("Scan was cancelled");
		}
		if (result.code !== 0) {
			throw new Error(result.stderr || "git ls-files failed");
		}

		const files = result.stdout.split("\n").filter(Boolean);
		return {
			content: [{ type: "text", text: `Found ${files.length} files` }],
			details: { count: files.length, sample: files.slice(0, 10) },
		};
	},

	onSession(event) {
		if (event.reason === "shutdown") {
			// cleanup resources if needed
		}
	},
});

export default factory;
```

Value imports of `@oh-my-pi/*` host packages and legacy `@mariozechner/*` / `@earendil-works/*` scopes resolve from omp's running packages. Other dependencies resolve from the tool's physical location. Within each load context, imports, re-exports and owned `require()` calls share one source record per graph file. Custom tools use `reload: false`. Repeated or concurrent calls for one canonical entry, including symlink aliases, reuse one context, graph walk and entry import. The canonical entry is the entry's real path. Each session still calls the tool factory with its own API. Different canonical entries and default reloads use separate source records, including package dependencies. A default reload reads edited source without replacing the entry's `reload: false` context. Default reloads re-evaluate reached package graph files and add separate records. Each context keeps an immutable graph, module kinds, own/dependency classification and start rank. A process-wide counter assigns the rank before graph preparation. Only relative or `#imports` paths from the entry make graph files extension-own. Package-name, absolute-path and `file:`-URL reaches alone make graph files package dependencies, including workspace packages. Borrowed `require` calls resolve from their exporting file and retain the path to that exporter. A package-name reach does not cancel an independent own path. Classification uses graph edges, not `node_modules` placement, and does not depend on traversal order. Tagged records use `?mtime=<rank>`. All other context-owned source records use `?omp-context=<rank>`, with the same rank. These keys appear in `require.cache`, `import.meta.url` and Bun messages and stack traces, including generated CommonJS frames. Graph CommonJS `require.cache` views hide ES records. Physical `__filename`, `__dirname` and `fileURLToPath(import.meta.url)` results stay unchanged. Bare, relative, `#imports`, package-self, `import.meta.resolve` and `createRequire(import.meta.url)` resolution keep their physical bases. Literal imports, re-exports, `import()` and recognized direct/`.call`/`.apply` require calls discover source files. Discovery includes own-base `createRequire` results and exported graph require functions. Required CommonJS package files join the graph when their require paths lead back to graph files, including across package roots. A foreign-base `createRequire` adds no discovery edge. Computed-only, hidden, `eval` and generated reaches discover no new target. Owned require functions include CommonJS wrapper require, Bun's available ESM require, `import.meta.require` and results of bound `createRequire` factories. Stored, passed, exported, returned, indirect and computed calls to known graph targets keep the function's originating context, including calls from generated code. Computed `import()` of an already-known graph target also keeps the context. Other targets keep native resolution and identity. The loader preserves statically referenced and captured require bindings. It does not give eval-only code a require binding that Bun would not supply. `createRequire` acquisitions bind through literal static imports/re-exports, literal or computed `import()`, and owned require calls for `node:module` or `module`. They also bind through `process.getBuiltinModule` with literal or computed arguments. Recognized process sources are global `process`, `globalThis.process` and the default `node:process` export. Dot access, destructuring and computed getter reads are recognized. Single-assignment `const`, `let` and `var` aliases of these process sources and getter values are included. Bound factories return owned require functions with either the file's base or a foreign base. Fresh factories acquired by generated code or opaque outside code remain native. The loader neither patches global `Module.createRequire` nor infers a function's defining record from a call stack. Builtin adapters use `?omp-node-module=<rank>`. Host-file identity follows the running host's actual resolutions and package real paths after symlinks. A separate same-name package at another real path is not a host file. Host native records remain independent, and host plain paths stay native. A relative or `#imports` own path can admit a host file under that context's key. Once admitted, every reach within that context uses its contextual record. A context with no own path uses the host's native record, including relative reaches from a package dependency. Unowned calls first respect existing bindings, native preloads and the ES package-dependency plain-record exception. Otherwise they select the prepared in-flight context tagging the target with the smallest rank. Without such a tagger, they select the earliest-started prepared retained context holding the target, including `reload: false` contexts. Selection materializes only that context's record, without another host-only evaluation. Graphs remain private until preparation succeeds. A later preparation can change which context wins subsequent unowned calls, while earlier holders retain their records. The ES package-dependency exception uses one independent plain-path record with native, unowned require capabilities. It also applies to absolute-path-only and `file:`-URL-only reaches, and without an in-flight tagger. It adds one separately counted plain evaluation if that record is absent. A user's command or script can load an extension file natively by plain path before the hook serves it. The context never adopts that native record. The extension can still reach it through an existing holder and that holder's original imports and require bindings. This can add a native evaluation outside context evaluations. Native host evaluations count separately once per file version, without counting the same preload twice. These are separate counts, not a fixed process-wide evaluation ceiling. The first ES-own transition removes the plain `require.cache` key, except canonical host native records, reserved ES package-dependency records and qualifying CommonJS records. A CommonJS record qualifies only when the file's own facts do not establish ES kind. The hook must also have served that CommonJS record, or a walk must hold the file as CommonJS. An earlier CommonJS-own join is not an ES-own transition. An ES namespace does not qualify as an ordinary CommonJS record. Existing holders keep removed records. If preparation fails before entry import, joined callers receive that error and the failed context is not retained. A later `reload: false` call starts a new context, rank and graph walk. Read errors for resolved graph files fail preparation, except missing-file errors. Once entry import starts, initialization failures follow the same Bun version's native cache behavior. On Bun 1.4.5, a failed CommonJS body runs again on the next require. An ES initialization failure stays cached. Failed attempts count separately from completed evaluations. CommonJS primitive exports, late mutations/reassignments, partial cycle exports and `module.loaded` match native Bun for ES-import and require entry. ES live bindings, cycles, default/no-default shape and `__esModule` interop follow native Bun. After entry settlement, a first lazy reach reads disk, then later reaches reuse its record. An owned require during pending top-level await gets Bun's native refusal without a second evaluation. After settlement, it gets the context's record. Graph-owned asset imports use `?omp-native-import=<type>` for Bun's native asset interpretation, including `text`, `file` and `json`. Asset reaches do not add code-discovery edges. Static attributes and runtime import options preserve native values, unsupported-type errors and getter order. Default reloads append `&mtime=<rank>` for fresh assets, including assets reached from package dependencies. `reload: false` retains its first native asset record, including native live-handle behavior. On Bun 1.4.5, an outside-load plain-path typed import intercepted by the code hook receives the code module, not the asset. This is a Bun hook limitation, not graph-owned asset behavior.

Parameter schemas may use the Zod-compatible omptype builder (`pi.zod`), native omptype builder (`pi.arktype`), or legacy-compatible TypeBox shim (`pi.typebox`) and flow through the shared validation/wire pipeline.

Factory return type:

- `CustomTool`
- `CustomTool[]`
- `Promise<CustomTool | CustomTool[]>`

## API surface passed to factories (`CustomToolAPI`)

From `types.ts` and `loader.ts`:

- `cwd`: host working directory
- `exec(command, args, options?)`: process execution helper
- `ui`: UI context (can be no-op in headless modes)
- `hasUI`: `false` in non-interactive flows
- `logger`: shared file logger
- `arktype`: injected omptype `type(...)` builder
- `zod`: injected Zod-compatible omptype builder
- `typebox`: compatibility shim for legacy TypeBox-style schemas
- `pi`: injected `@oh-my-pi/pi-coding-agent` exports
- `pushPendingAction(action)`: stage a preview action that is finalized by writing a plain-text reason to `xd://resolve` or `xd://reject`

The loader starts with a no-op UI context and `hasUI: false`. Library hosts can
call the returned `setUIContext(...)` when real UI is ready. Normal SDK
filesystem-tool bootstrap currently does not call that setter, so the factory
API's UI remains no-op even when the session has a TUI. If the runtime did not
provide a pending-action store, calling `pushPendingAction` throws
`Pending action store unavailable for custom tools in this runtime.`

## Execution contract and typing

`CustomTool.execute` signature:

```ts
execute(toolCallId, params, onUpdate, ctx, signal);
```

- `params` is statically typed from its omptype or TypeBox schema via `Static<TParams>`.
- Runtime argument validation happens before execution in the agent loop.
- `onUpdate` emits partial results for UI streaming.
- `ctx` includes `sessionManager`, `modelRegistry`, current `model`, `isIdle()`, `hasQueuedMessages()`, `abort()`, and `localProtocolOptions`. The public context type also permits `settings`, `fetch`, and `autoApprove`, but the normal SDK conversion does not populate those three fields.
- `signal` carries cancellation and may be `undefined`.

The session bootstrap bridge converts custom tools to extension `ToolDefinition`s and forwards calls in the correct argument order. `CustomToolAdapter` remains available to library consumers that directly adapt a custom tool to the agent tool interface.

Tool definitions may also declare `strict`, `hidden`, `loadMode`, `deferrable`, `readsSkillUris`, `mcpServerName`, `mcpToolName`, `legacyName`, and `approval`. When `loadMode` is omitted, custom tool names default to `"discoverable"` except for the canonical essential built-in names (`read`, `write`, `bash`, `edit`, `glob`, `find`, `eval`, `task`, `wait`, `learn`, `manage_skill`, `context_notes`, and `new_context`), which default to `"essential"` so wrappers or re-registrations do not demote them. An explicit `loadMode` always wins; use `"essential"` to keep any other tool top-level.

Although the public `CustomTool` type also declares `formatApprovalDetails`, `describeCall`, and `describeResult`, the SDK/discovery conversion does not propagate those callbacks into the registered definition. Direct `CustomToolAdapter` consumers retain them.

## How tools are exposed to the model

- Session bootstrap wraps included SDK-provided and discovered custom tools as extension tool definitions; library consumers may instead use `CustomToolAdapter` directly.
- They are inserted into the session tool registry by name.
- Unrestricted SDK bootstrap auto-enables custom and extension-registered tools unless the effective registry winner is hidden/default-inactive. Explicit `toolNames` can enable hidden tools. Restricted sessions exclude SDK-provided custom tools unless `allowRestrictedCustomTools: true`, and expose an opted-in custom tool only when its name appears in `toolNames`; ambient filesystem tool discovery is skipped.
- With `tools.xdev` enabled and the `read`/`write` transport available, enabled discoverable tools are mounted under `xd://` rather than advertised as top-level functions. Explicitly requested tools and essential tools stay top-level.
- CLI `--tools` validates against the fully discovered session registry, including registered custom tools. Unknown names and unavailable built-ins produce distinct errors.

## Rendering hooks

Optional rendering hooks:

- `renderCall(args, options, theme)`
- `renderResult(result, options, theme)`

The normal SDK and filesystem-discovery paths wrap custom tools as extensions. On those paths, `renderResult` receives only the three arguments above; the bridge does not forward the original tool arguments. The public `CustomTool` type retains an optional fourth `args` parameter for direct `CustomToolAdapter` consumers.

On extension-adapter paths, `renderCall`'s `options` argument additionally answers the `Theme` API, allowing upstream pi renderers to use their second argument for styling. The third argument remains the theme, not upstream pi's context object.

Runtime behavior in TUI:

- If hooks exist, tool output is rendered inside a `Box` container.
- `renderResult` receives `{ expanded, isPartial, spinnerFrame? }` as its `options` argument.
- Renderer errors are caught and logged; UI falls back to default text rendering.

## Session/state handling

Optional `onSession(event, ctx)` receives session lifecycle events, including:

- `start`, `switch`, `branch`, `tree`, `shutdown`
- `auto_compaction_start`, `auto_compaction_end`
- `auto_retry_start`, `auto_retry_end`
- `ttsr_triggered`, `todo_reminder`

Use `ctx.sessionManager` to reconstruct state from history when branch/session context changes.

## Failures and cancellation semantics

### Synchronous/async failures

- Throwing (or rejected promises) in `execute` is treated as tool failure.
- Agent runtime converts failures into tool result messages with `isError: true` and error text content.
- With extension wrappers, `tool_result` handlers can further rewrite content/details and even override error status.

### Cancellation

- Agent abort propagates through `AbortSignal` to `execute`.
- Forward `signal` to subprocess work (`pi.exec(..., { signal })`) for cooperative cancellation.
- `ctx.abort()` lets a tool request abort of the current agent operation.

### onSession errors

- Normal session integration catches and logs `onSession` errors as warnings; library consumers using their own lifecycle dispatch must supply their own error handling.

## Real constraints to design for

- Tool names must be globally unique in the active registry.
- Prefer deterministic, schema-shaped outputs in `details` for renderer/state reconstruction.
- Guard UI usage with `pi.hasUI`.
- Treat `.md`/`.json` in tool directories as metadata, not executable modules.
