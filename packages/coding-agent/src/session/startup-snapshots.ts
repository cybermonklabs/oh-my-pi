/**
 * The skill and rule lists, `local://` mapping and MCP manager of a top-level session that is still starting. A session
 * publishes these for callers that name no session only once it holds its agent id (`holdProcessSnapshots`); its own
 * extension and custom-tool factories run before that. While one of those factory calls runs ({@link openStartupFactory}
 * inside a {@link beginStartupSnapshots} loading), `skill://` and `rule://` without a context resolve against the
 * starting session's lists, while no session that took the process-wide lists since the loading began holds them; and
 * `local://` without a context and `MCPManager.instance()` give its mapping and manager, each while no session that
 * took that one since holds it. The process-wide values themselves are untouched. Module evaluation is outside the
 * scope: Bun does not carry an `AsyncLocalStorage` store into a module that `import()` evaluates.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Rule } from "../capability/rule";
import type { Skill } from "../extensibility/skills";
import type { LocalProtocolOptions } from "../internal-urls/local-protocol";
import type { MCPManager } from "../mcp/manager";
import { isProcessSnapshotHeldSince, isProcessSnapshotPublishable, processSnapshotHoldMark } from "./process-snapshots";

/** What a starting session's own factories read. */
export interface StartupSnapshots {
	readonly skills: readonly Skill[];
	readonly rules: readonly Rule[];
	/** The `local://` mapping the session publishes once it holds its agent id; undefined leaves the published one. */
	readonly localProtocolOptions?: LocalProtocolOptions;
	/** The MCP manager the session publishes once it holds its agent id; undefined leaves the published one. */
	readonly mcpManager?: MCPManager;
}

/** One session's startup, shared by its factory calls and those of the subagents they create. */
interface Startup {
	/** How many process snapshot holds had been taken when the session's factory loading began. */
	readonly mark: number;
	/** Whether the session has published its lists, or left its startup without publishing them. */
	ended: boolean;
}

interface StartupScope {
	/** The starting session's lists; undefined once the scope is over. */
	lists: StartupSnapshots | undefined;
	/** Whether `skill://` and `rule://` read `lists` here: only within one factory call, until its loader is done with it. */
	active: boolean;
	startup: Startup | undefined;
}

const startupScope = new AsyncLocalStorage<StartupScope>();

/** A starting session's factory loading ({@link beginStartupSnapshots}). */
export interface StartupLoading {
	/**
	 * Runs `load` (part of the session's factory loading) so that each factory call it opens with
	 * {@link openStartupFactory} reads the session's lists. Nothing else in `load` reads them, and they are gone once
	 * `load` settles.
	 */
	run<T>(load: () => Promise<T>): Promise<T>;
}

/** The factory loading of a session's own startup ({@link beginStartupSnapshots}). */
export interface SessionStartupLoading extends StartupLoading {
	/**
	 * Ends the session's startup: no factory reads its lists any more, the factories of subagents it created included.
	 * The session calls it once it publishes its lists, or leaves its startup without publishing them.
	 */
	end(): void;
}

/**
 * Begins a starting session's factory loading with its lists. A session that takes the process-wide lists from now on,
 * one an earlier factory started included, takes precedence over them in every later factory call while it holds them.
 */
export function beginStartupSnapshots(snapshots: StartupSnapshots): SessionStartupLoading {
	const startup: Startup = { mark: processSnapshotHoldMark(), ended: false };
	return {
		...startupLoading(snapshots, startup),
		end: () => {
			startup.ended = true;
		},
	};
}

/**
 * The factory loading of the starting session whose factory call runs here, for a subagent that factory starts: the
 * subagent's own factories read the starting session's lists until that session's startup ends. Undefined outside
 * such a call.
 */
export function inheritStartupSnapshots(): StartupLoading | undefined {
	const store = startupScope.getStore();
	return store?.active && store.lists && store.startup && !store.startup.ended
		? startupLoading(store.lists, store.startup)
		: undefined;
}

function startupLoading(snapshots: StartupSnapshots, startup: Startup): StartupLoading {
	return {
		run: async load => {
			const scope: StartupScope = { lists: snapshots, active: false, startup };
			try {
				return await startupScope.run(scope, load);
			} finally {
				scope.lists = undefined;
			}
		},
	};
}

/** One factory call's startup scope ({@link openStartupFactory}). */
export interface StartupFactoryScope {
	/** Calls `factory` inside the scope and returns what it returns, untouched. */
	run<T>(factory: () => T): T;
	/** Ends the scope. The loader calls it once it has awaited the factory's return inside `run`. */
	end(): void;
}

/**
 * Opens the startup scope of one extension or custom-tool factory call. The loader calls the factory through `run`,
 * awaits its return inside `run` too, and calls `end` in a `finally`. The scope reads the starting
 * session's lists only when the loader runs in {@link StartupLoading.run}; a factory loaded from anywhere else,
 * including inside another factory call or from work one left behind, reads the published lists.
 *
 * Work the factory queues before it returns can run before the loader's `await` completes, and then still sees the
 * starting session's lists. That is narrower than publishing the lists before the factories run, which let work a
 * factory left behind see them for as long as the session held them.
 */
export function openStartupFactory(): StartupFactoryScope {
	const store = startupScope.getStore();
	const lists = store && !store.active ? store.lists : undefined;
	const scope: StartupScope = { lists, active: lists !== undefined, startup: store?.startup };
	return {
		run: factory => startupScope.run(scope, factory),
		end: () => {
			scope.active = false;
			scope.lists = undefined;
		},
	};
}

/** Runs `start` with no starting session's lists: a session created inside another session's factory. */
export function withoutStartupSnapshots<T>(start: () => T): T {
	return startupScope.run({ lists: undefined, active: false, startup: undefined }, start);
}

/**
 * The starting session's lists while one of its own factory calls runs, its startup has not ended, and no session that
 * took the process-wide lists since its factory loading began still holds them; undefined everywhere else. A session a
 * factory starts reads its own lists once it holds them, and so do that factory and the later ones, as when the
 * starting session published its lists before its factories ran and the newer session published over them. Once that
 * session ends, the factories read the starting session's lists again.
 */
export function startupSnapshots(): Pick<StartupSnapshots, "skills" | "rules"> | undefined {
	const scope = startupScope.getStore();
	const startup = scope?.active ? scope.startup : undefined;
	return startup && !startup.ended && !isProcessSnapshotHeldSince(startup.mark) ? scope?.lists : undefined;
}

/**
 * The starting session's `local://` mapping, on the terms of {@link startupSnapshots} applied to the mapping alone, and
 * only while it may still be published.
 */
export function startupLocalProtocolOptions(): LocalProtocolOptions | undefined {
	return startupValue("localProtocolOptions");
}

/**
 * The starting session's MCP manager, on the terms of {@link startupSnapshots} applied to the manager alone, and only
 * while it may still be published: not once its owner withdrew it to disconnect it.
 */
export function startupMcpManager(): MCPManager | undefined {
	return startupValue("mcpManager");
}

function startupValue<K extends "localProtocolOptions" | "mcpManager">(value: K): StartupSnapshots[K] {
	const scope = startupScope.getStore();
	const startup = scope?.active ? scope.startup : undefined;
	if (!startup || startup.ended || isProcessSnapshotHeldSince(startup.mark, value)) return undefined;
	const candidate = scope?.lists?.[value];
	return candidate && isProcessSnapshotPublishable(value, candidate) ? candidate : undefined;
}
