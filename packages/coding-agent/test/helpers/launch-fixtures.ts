/**
 * Fixtures of the same-id launch tests (`task/executor-pass-through.test.ts`, `task/isolation-release.test.ts`): reads
 * of what a launch leaves under an id (files, stored transcripts, leases, claims, the registry record, frames, the
 * owner's MCP view), an owner parked and revivable as an idle subagent is, the session storages a launch runs on, mock
 * and served models, and the threads a launch runs on (a worker-homed parent's worker, a pool that places runs on a
 * worker).
 */
import { vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { type AgentReviveState, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	createMCPProxyTools,
	type ExecutorOptions,
	finalizeSubagentLifecycle,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import * as labelModule from "@oh-my-pi/pi-coding-agent/task/label";
import type { ThreadService } from "@oh-my-pi/pi-coding-agent/thread/services";
import { agentsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import { identityThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/identity";
import {
	SubagentWorker,
	SubagentWorkerPool,
	setSubagentWorkerPoolForTests,
} from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import type { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { HomedLaunchProbe, HomedLaunchProbeGlobals } from "../fixtures/homed-launch-worker";
import { LOADED_TOOL, LOADER_TOOL } from "../fixtures/lazy-loader-mcp";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "../session/sql-session-lease-fixture";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import type { Cleanups } from "./cleanup";
import { FakeChatServer } from "./fake-chat-server";
import { createSessionDefaults } from "./session-defaults";

/**
 * One entry of a directory tree: a file as its text when its bytes are UTF-8 text, else as their length and SHA-256;
 * a symlink as its target; a directory as itself. Equal entries are equal bytes.
 */
export type TreeEntry =
	| { text: string }
	| { bytes: number; sha256: string }
	| { symlink: string }
	| { directory: true };

export function fileEntry(bytes: Buffer): TreeEntry {
	const text = bytes.toString("utf8");
	if (!text.includes("\0") && Buffer.from(text, "utf8").equals(bytes)) return { text };
	return { bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

/** Every entry under `dir`, at any depth, as a {@link TreeEntry} by its path relative to `dir`; `null` when `dir` is gone. */
export async function treeEntries(dir: string): Promise<Record<string, TreeEntry> | null> {
	let found;
	try {
		found = await fs.readdir(dir, { recursive: true, withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const entries: Record<string, TreeEntry> = {};
	for (const entry of found) {
		const file = path.join(entry.parentPath, entry.name);
		const relative = path.relative(dir, file);
		if (entry.isSymbolicLink()) entries[relative] = { symlink: await fs.readlink(file) };
		else if (entry.isDirectory()) entries[relative] = { directory: true };
		else entries[relative] = fileEntry(await fs.readFile(file));
	}
	return entries;
}

/**
 * Every file a key-indexed `storage` (SQL storage) holds under `dir`, by its path relative to `dir`, as its text, once
 * the writes it queued have landed; `null` for a storage on disk, whose files {@link treeEntries} reads.
 */
export async function storedEntries(storage: SessionStorage, dir: string): Promise<Record<string, TreeEntry> | null> {
	if (!storage.listAllSync) return null;
	await storage.drain();
	await storage.refresh?.();
	const entries: Record<string, TreeEntry> = {};
	for (const file of storage.listAllSync()) {
		if (!path.resolve(file).startsWith(`${path.resolve(dir)}${path.sep}`)) continue;
		entries[path.relative(dir, file)] = { text: await storage.readText(file) };
	}
	return entries;
}

/**
 * Which file sits at `file`: its inode and modification time in nanoseconds, as strings, so a file deleted and written
 * again with the same bytes reads as another file. `null` when nothing is there.
 */
export async function fileIdentity(file: string): Promise<{ ino: string; mtimeNs: string } | null> {
	try {
		const stat = await fs.stat(file, { bigint: true });
		return { ino: stat.ino.toString(), mtimeNs: stat.mtimeNs.toString() };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/**
 * Who holds the file-storage ownership lease of session `sessionId`, whose lock files live in `dir` (see
 * `tryAcquireSessionLease`; a plain-token id names its lock file): whether it is held, every lock file there, and the
 * session's lock file as bytes and identity (`null` where the platform keeps no lock file).
 */
export async function leaseOf(dir: string, sessionId: string) {
	const lockFile = path.join(dir, sessionId);
	const identity = await fileIdentity(lockFile);
	let lockFiles: string[] = [];
	try {
		lockFiles = (await fs.readdir(dir)).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return {
		held: isSessionLeaseHeld(sessionId),
		lockFiles,
		lockFile: identity && { contents: fileEntry(await fs.readFile(lockFile)), ...identity },
	};
}

/** A claim a storage granted on a session: the session, its path relative to the test's root, and whether it writes. */
export interface GrantedClaim {
	sessionId: string;
	file: string;
	writer: boolean;
}

/**
 * Records every claim `storage` grants from now on, through `claimSession` and `acquireSessionClaim` (the store's
 * claimed paths), and returns a reader of the claims whose release has not run, in the order they were granted, each
 * with its path relative to `root`.
 */
export function recordClaims(storage: SessionStorage, root: string): () => GrantedClaim[] {
	const granted: Array<GrantedClaim & { released: boolean }> = [];
	const track = (
		release: (() => void) | null,
		sessionId: string,
		sessionPath: string,
		writer: boolean,
	): (() => void) | null => {
		if (!release) return null;
		const claim = { sessionId, file: path.relative(root, path.resolve(sessionPath)), writer, released: false };
		granted.push(claim);
		return () => {
			claim.released = true;
			release();
		};
	};
	const claimSession = storage.claimSession?.bind(storage);
	if (claimSession) {
		vi.spyOn(storage, "claimSession").mockImplementation((sessionId, sessionPath, options) =>
			track(claimSession(sessionId, sessionPath, options), sessionId, sessionPath, options?.writer === true),
		);
	}
	const acquireSessionClaim = storage.acquireSessionClaim?.bind(storage);
	if (acquireSessionClaim) {
		vi.spyOn(storage, "acquireSessionClaim").mockImplementation(async (sessionId, sessionPath, options) =>
			track(
				await acquireSessionClaim(sessionId, sessionPath, options),
				sessionId,
				sessionPath,
				options?.writer === true,
			),
		);
	}
	return () =>
		granted.filter(claim => !claim.released).map(({ sessionId, file, writer }) => ({ sessionId, file, writer }));
}

/** The session storage a launch runs on, and how that storage records the owner's lease. */
export interface StorageLeg {
	readonly storage: SessionStorage;
	/**
	 * Session `sessionId`'s lease (the owner's by default) as the storage records it, apart from the claims
	 * {@link recordClaims} reads.
	 */
	lease(sessionId?: string): Promise<unknown>;
	/** Whether the storage records the owner's lease as held, where it keeps one beyond the store's own claims. */
	readonly held?: () => Promise<boolean | null>;
	/**
	 * Store `text` at `file` as a process wrote it earlier and let go of it: through a writer that claims nothing, and
	 * then loaded into {@link storage}'s view. A store that claims sessions writes no id-less session (an agent's
	 * transcript named by its agent id, a `host.jsonl`) it holds no claim on.
	 */
	seed(file: string, text: string): Promise<void>;
	close(): PromiseLike<void>;
}

/** The session storages a refused launch runs on: files, and SQL storage on SQLite and on each server a URL names. */
export const LAUNCH_STORAGES: ReadonlyArray<{
	name: string;
	adapter?: SqlSessionStorageAdapter;
	url: string | undefined;
}> = [{ name: "file", url: "file" }, ...LEASE_BACKENDS.map(({ adapter, url }) => ({ name: adapter, adapter, url }))];

/**
 * The storage `backend` names, with its reads of a session's lease (session `sessionId`'s by default): on file storage
 * the OS lock under `ownersDir`; on SQL storage whether the store found its claim lost and, on a server, the lease
 * rows. A SQLite claim is an OS lock the store keeps in this process, with no lease row: only its claim calls show it.
 */
export async function openStorageLeg(
	backend: { adapter?: SqlSessionStorageAdapter; url: string | undefined },
	ownersDir: string,
	sessionId: string,
): Promise<StorageLeg> {
	const { adapter, url } = backend;
	if (!adapter) {
		const storage = new FileSessionStorage();
		return {
			storage,
			lease: (id = sessionId) => leaseOf(ownersDir, id),
			held: async () => isSessionLeaseHeld(sessionId),
			seed: (file, text) => storage.writeText(file, text),
			close: async () => {},
		};
	}
	if (!url) throw new Error(`No ${adapter} database is named for this run.`);
	const db = await openLeaseDb(adapter, url);
	try {
		const storage = await db.open({ lease: STILL });
		let seeder: SessionStorage | undefined;
		const seed = async (file: string, text: string) => {
			seeder ??= await db.open({ claims: false });
			await seeder.writeText(file, text);
			await seeder.drain();
			await storage.refresh?.({ paths: [file] });
		};
		if (adapter === "sqlite") {
			return {
				storage,
				lease: async (id = sessionId) => ({ lost: storage.sessionClaimLost?.(id) ?? false }),
				seed,
				close: () => db[Symbol.asyncDispose](),
			};
		}
		const rows = async (id: string) => (await db.leases(id)).map(({ holder, host, pid }) => ({ holder, host, pid }));
		return {
			storage,
			lease: async (id = sessionId) => ({ rows: await rows(id), lost: storage.sessionClaimLost?.(id) ?? false }),
			held: async () => (await rows(sessionId)).length > 0,
			seed,
			close: () => db[Symbol.asyncDispose](),
		};
	} catch (error) {
		await db[Symbol.asyncDispose]();
		throw error;
	}
}

/** `server/tool` of the tool beta's lazy loader adds while a call to it runs. */
export const BETA_LOADED = `beta/${LOADED_TOOL}`;

/** `server/tool` of the tools among `tools` that a server added while a call to it ran ({@link LOADED_TOOL}). */
export function loadedTools(tools: readonly { mcpServerName?: string; mcpToolName?: string }[]): string[] {
	return tools
		.filter(tool => tool.mcpToolName === LOADED_TOOL)
		.map(tool => `${tool.mcpServerName}/${tool.mcpToolName}`)
		.sort();
}

/** Call `server`'s loader as the session whose MCP view is `scope`, or as the owning session without one. */
export async function callLoader(manager: MCPManager, server: string, scope?: string): Promise<void> {
	const tools = scope === undefined ? manager.getTools() : createMCPProxyTools(manager, scope);
	const loader = tools.find(tool => tool.mcpServerName === server && tool.mcpToolName === LOADER_TOOL);
	if (!loader?.execute) throw new Error(`The MCP fixture's ${server} offers no ${LOADER_TOOL}.`);
	await loader.execute(`${scope ?? "owning-session"}-load-${server}`, {}, undefined, {} as CustomToolContext);
}

/**
 * The MCP view `scope` names on `manager`, where only the owning session's view sees {@link BETA_LOADED}: whether it
 * is open, the tools a server added that it sees, and its grants. Opening a view that is open changes nothing; one
 * that is not opens from the owning session's view, sees beta's tool, and is closed again. An open view's grants are
 * read by closing it and opening it again with them, as a park and its revive do.
 */
export function mcpViewOf(manager: MCPManager, scope: string) {
	manager.openToolScope(scope);
	const tools = loadedTools(manager.getTools(scope));
	const open = !tools.includes(BETA_LOADED);
	const grants = manager.closeToolScope(scope);
	if (open) {
		manager.openToolScope(scope, null);
		manager.grantToolScope(scope, grants);
	}
	return { open, tools, grants };
}

/** Every field of `ref`: its live session by reference, every other field by value. */
export function recordOf(ref: AgentRef | undefined) {
	if (!ref) return undefined;
	const { session, ...fields } = ref;
	return { session, fields: structuredClone({ ...fields, sessionFile: ref.sessionFile }) };
}

/** What the reviver of an owner {@link parkRevivableOwner} parked was asked, and the session it hands back. */
export interface OwnerReviver {
	/** The parked refs it revived, in the order it was asked. */
	readonly revived: AgentRef[];
	/** How many times the owner's adoption let go of it: released, replaced, removed or forgotten. */
	dropped: number;
	readonly session: AgentSession;
}

/** A session of an owner {@link parkRevivableOwner} parks or revives; a park reads its usage, as of a real session. */
function ownerSession(): AgentSession {
	return {
		...createSessionDefaults(),
		sessionManager: { getUsageStatistics: () => ({ cost: 0, subagentCost: 0 }) },
	} as unknown as AgentSession;
}

/** Revives a parked owner with its reviver's session. Module-level, as an adoption's plain-data reviver is. */
function reviveOwner(expected: AgentRef, reviver: OwnerReviver): Promise<AgentSession> {
	reviver.revived.push(expected);
	return Promise.resolve(reviver.session);
}

/** Counts each time an adoption lets go of the owner's reviver. Module-level, as {@link reviveOwner} is. */
function dropOwnerReviver(reviver: OwnerReviver): void {
	reviver.dropped++;
}

/**
 * Registers `input` as a subagent whose run goes on, ends that run as a kept-alive run ends (`finalizeSubagentLifecycle`
 * marks it idle, and the lifecycle adopts it with a warm reviver), then parks it as its idle TTL does: it is `parked`,
 * holds no session, and stays adopted with its reviver, so a spawn of its id reclaims nothing and a request to it
 * revives it. `cleanups` releases it. Returns its ref and what its reviver was asked.
 */
export async function parkRevivableOwner(
	cleanups: Cleanups,
	input: Omit<RegisterInput, "session" | "status">,
	run: { isolated: boolean },
): Promise<{ owner: AgentRef; reviver: OwnerReviver }> {
	const session = ownerSession();
	const owner = AgentRegistry.global().register({ ...input, session, status: "running" });
	cleanups.add(() => AgentLifecycleManager.global().release(input.id, owner));
	const reviver: OwnerReviver = { revived: [], dropped: 0, session: ownerSession() };
	const revive: AgentReviveState<OwnerReviver> = { reviver: reviveOwner, dropped: dropOwnerReviver, state: reviver };
	await finalizeSubagentLifecycle({
		id: input.id,
		session,
		aborted: false,
		keepAlive: true,
		isolated: run.isolated,
		// No idle timer: the park below is the one it fires.
		agentIdleTtlMs: 0,
		reviveSession: revive,
	});
	const lifecycle = AgentLifecycleManager.global();
	await lifecycle.park(input.id);
	if (owner.status !== "parked" || owner.session || !lifecycle.has(input.id, owner)) {
		throw new Error(`The owner "${input.id}" is not parked and adopted.`);
	}
	return { owner, reviver };
}

/** A frame a bus sent under an agent id. */
export interface FrameUnderId {
	bus: string;
	channel: string;
	status: unknown;
	description: unknown;
}

/**
 * Records every frame each of `buses` sends from now on, on every channel, and returns a reader of the frames whose
 * `id` or `progress.id` is a given id.
 */
export function recordFrames(buses: Record<string, EventBus>): (id: string) => FrameUnderId[] {
	const sent = Object.entries(buses).map(([bus, eventBus]) => ({ bus, emit: vi.spyOn(eventBus, "emit") }));
	return id =>
		sent.flatMap(({ bus, emit }) =>
			emit.mock.calls.flatMap(([channel, data]): FrameUnderId[] => {
				if (typeof data !== "object" || data === null) return [];
				const frame = data as {
					id?: unknown;
					status?: unknown;
					description?: unknown;
					progress?: { id?: unknown; status?: unknown; description?: unknown };
				};
				if (frame.id !== id && frame.progress?.id !== id) return [];
				return [
					{
						bus,
						channel,
						status: frame.status ?? frame.progress?.status,
						description: frame.description ?? frame.progress?.description,
					},
				];
			}),
		);
}

/** The settings a launch on the mock models runs with: the mock model, and nothing that runs beside its turn. */
export function launchSettings(): Settings {
	return Settings.isolated({
		"async.enabled": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
}

/**
 * Models on `authStorage` whose `mock/mock-model`, listed first, answers as `handler` does (by default every request
 * with one line), and whose task labels resolve at once, so a label frame sent before a refusal is among the frames
 * recorded.
 */
export function mockModels(
	authStorage: AuthStorage,
	handler: MockHandler = () => ({ content: ["The launch's reply."] }),
): ModelRegistry {
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const mock = createMockModel({ handler });
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("The launch's label");
	return modelRegistry;
}

/**
 * Starts a subagent worker whose agent registry and lifecycle are main's, the thread of a parent homed there, and
 * returns the launches that parent makes; `cleanups` stops the worker and waits until its thread has ended.
 */
export async function startHomedParentWorker(cleanups: Cleanups): Promise<HomedLaunchProbe> {
	const homedParent = Promise.withResolvers<HomedLaunchProbe>();
	const probeService: ThreadService = {
		name: "homed-launch-probe",
		globals: (): HomedLaunchProbeGlobals => ({ ready: probe => homedParent.resolve(probe) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/homed-launch-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, probeService],
		initTimeoutMs: 60_000,
	});
	cleanups.add(async () => {
		worker.terminate("test end");
		await worker.ended;
	});
	await worker.ready;
	return homedParent.promise;
}

/**
 * A chat server a worker's model registry finds through `models.yml` in `agentDir` (the agent dir workers start
 * with), models that resolve its model, a pool that places every run on one real subagent worker, and the options of a
 * launch on that model (a task agent whose system prompt lets the server hold its turns, nothing that runs beside its
 * turn); `cleanups` stops the server and the pool.
 */
export async function onWorkerPool(cleanups: Cleanups, agentDir: string) {
	const server = new FakeChatServer();
	cleanups.add(() => server.stop());
	const modelsPath = await server.writeModelsYml(agentDir);
	const authStorage = createInMemoryAuthStorage();
	cleanups.add(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage, modelsPath);
	await modelRegistry.refresh();
	const pool = new SubagentWorkerPool({
		maxWorkers: () => 1,
		idleMs: 600_000,
		hostsOnMain: false,
		worker: { initTimeoutMs: 60_000 },
	});
	setSubagentWorkerPoolForTests(pool);
	cleanups.add(() => {
		setSubagentWorkerPoolForTests(undefined);
		pool.dispose();
	});
	const launch: Pick<ExecutorOptions, "agent" | "modelOverride" | "settings"> = {
		agent: {
			name: "task",
			description: "Task agent",
			systemPrompt: server.marker,
			tools: ["read"],
			source: "bundled",
		},
		modelOverride: FakeChatServer.MODEL,
		settings: Settings.isolated({
			"async.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"task.completionProbe": false,
			modelRoles: { default: FakeChatServer.MODEL },
		}),
	};
	return { server, pool, authStorage, modelRegistry, launch };
}
