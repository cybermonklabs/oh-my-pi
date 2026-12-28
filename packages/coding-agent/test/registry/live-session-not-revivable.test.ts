import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { enqueueSend, executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	type AgentLifecycleApi,
	AgentLifecycleManager,
	type AgentReviver,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
	qualifyPersistedAgentId,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	ensurePersistedRoster,
	lookOnceMore,
	rosterRestorePending,
	registerPersistedSubagents,
	registerRestoreTranscript,
	setRosterLookupWaitForTests,
	waitForPersistedRosterRefresh,
} from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	sessionJournalLiveness,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { SQL } from "bun";

/**
 * A session that only records what was delivered to it: these tests are about
 * which session a message reaches, not what the agent does with it.
 */
interface FakeSession {
	session: AgentSession;
	delivered: IrcMessage[];
}

/**
 * A file storage whose directory loads can be held at a gate or made to fail
 * once: it holds a roster scan in place before the scan lists anything.
 */
function gatedStorage() {
	const storage: SessionStorage = new FileSessionStorage();
	let gate: Promise<void> = Promise.resolve();
	let open = () => {};
	let failNext = false;
	let onLoad = () => {};
	storage.load = async () => {
		onLoad();
		await gate;
		if (failNext) {
			failNext = false;
			throw Object.assign(new Error("EIO: injected load fault"), { code: "EIO" });
		}
	};
	return {
		storage,
		hold(): void {
			const held = Promise.withResolvers<void>();
			gate = held.promise;
			open = held.resolve;
		},
		release(): void {
			open();
		},
		failNextLoad(): void {
			failNext = true;
		},
		/** Resolves when a scan next loads a directory: it has started. */
		nextLoad(): Promise<void> {
			const loaded = Promise.withResolvers<void>();
			onLoad = () => {
				onLoad = () => {};
				loaded.resolve();
			};
			return loaded.promise;
		},
	};
}

/** `promise`'s value, or `"held"` when it has not settled within `ms`. */
function unlessHeld<T>(promise: Promise<T>, ms = 5_000): Promise<T | "held"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "held" as const)]);
}

/** Counts the listings of `rootFile`'s artifacts directory: one per roster scan of that root. */
function countRootListings(rootFile: string): { count(): number; restore(): void } {
	const dir = rootFile.slice(0, -".jsonl".length);
	let listings = 0;
	const realListFilesSync = FileSessionStorage.prototype.listFilesSync;
	const list = spyOn(FileSessionStorage.prototype, "listFilesSync").mockImplementation(function (
		this: FileSessionStorage,
		...args: Parameters<typeof realListFilesSync>
	) {
		if (args[0] === dir) listings++;
		return Reflect.apply(realListFilesSync, this, args);
	} as typeof realListFilesSync);
	return { count: () => listings, restore: () => list.mockRestore() };
}

/** Opens an unrelated transcript outside the tree; each `claimForWriting` on it is a writer change here. */
async function unrelatedWriter(tempDir: TempDir, name: string, cwd: string): Promise<SessionManager> {
	const file = await writeTranscript(tempDir.join("elsewhere"), name, cwd);
	return SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
}

function makeFakeSession(): FakeSession {
	const delivered: IrcMessage[] = [];
	const session = {
		isStreaming: false,
		deliverIrcMessage: async (msg: IrcMessage) => {
			delivered.push(msg);
			return "injected" as const;
		},
		emitIrcRelayObservation: () => {},
		dispose: async () => {},
	};
	return { session: session as unknown as AgentSession, delivered };
}

/** A transcript a roster scan accepts: header, persisted contract, one turn. */
async function writeTranscript(sessionDir: string, name: string, cwd: string): Promise<string> {
	fs.mkdirSync(sessionDir, { recursive: true });
	const manager = SessionManager.create(cwd, sessionDir, new FileSessionStorage());
	await manager.ensureOnDisk();
	manager.appendSessionInit({ systemPrompt: ["lane prompt"], task: "lane task", tools: ["read"] });
	manager.appendMessage({ role: "user", content: "earlier work", timestamp: Date.now() });
	const created = manager.getSessionFile();
	if (!created) throw new Error("Expected a persisted session file");
	await manager.close();
	const target = path.join(sessionDir, `${name}.jsonl`);
	fs.renameSync(created, target);
	return target;
}

/**
 * Hold a transcript's ownership lease the way another thread of this process
 * does, a subagent worker: that thread keeps its leases in its own table, so
 * this thread sees the journal held, by no session of its own.
 */
async function holdLeaseFromAnotherThread(sessionFile: string): Promise<{ release(): void }> {
	const id = await readSessionHeaderId(sessionFile);
	const lease = id === undefined ? null : tryAcquireSessionLease(id);
	if (!lease) throw new Error(`Expected to take the lease of ${sessionFile}`);
	return lease;
}

/**
 * Branch tips in a transcript: one writer leaves one, a second writer
 * appending beside it leaves two.
 */
async function leaves(sessionFile: string): Promise<number> {
	const entries = Bun.JSONL.parse(await Bun.file(sessionFile).text()) as Array<{ id?: string; parentId?: string }>;
	const tips = new Set(entries.flatMap(entry => (entry.id === undefined ? [] : [entry.id])));
	for (const entry of entries) {
		if (entry.parentId !== undefined) tips.delete(entry.parentId);
	}
	return tips.size;
}

function jsonlFilesIn(dir: string): string[] {
	return fs
		.readdirSync(dir)
		.filter(name => name.endsWith(".jsonl"))
		.sort();
}

/** The root transcript, the lane transcript inside its artifacts tree, and a parked sibling. */
interface Tree {
	dir: string;
	rootFile: string;
	laneFile: string;
	parkedFile: string;
}

async function buildTree(tempDir: TempDir): Promise<Tree> {
	const dir = tempDir.path();
	const rootFile = await writeTranscript(dir, "root", dir);
	const artifacts = path.join(dir, "root");
	const laneFile = await writeTranscript(artifacts, "Lane", dir);
	const parkedFile = await writeTranscript(artifacts, "Parked", dir);
	return { dir, rootFile, laneFile, parkedFile };
}

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../../src/session/session-manager.ts");
const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");

/**
 * A second omp process running one transcript as its own session: it opens the
 * journal and takes the writer claim, exactly as a pane resumed on that file
 * does, then holds both until it is told to exit. The lease it takes is the
 * only thing this process can see of it, which is the point.
 */
class HoldingProcess {
	readonly #child: Bun.Subprocess<"pipe", "pipe", "pipe">;

	private constructor(child: Bun.Subprocess<"pipe", "pipe", "pipe">) {
		this.#child = child;
	}

	static async run(tempDir: TempDir, sessionFile: string): Promise<HoldingProcess> {
		const script = tempDir.join("holding-process.ts");
		await Bun.write(
			script,
			[
				`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};`,
				`import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};`,
				"const manager = await SessionManager.open(process.argv[2], process.argv[3], new FileSessionStorage(), {",
				"	suppressBreadcrumb: true,",
				"	throwIfMissing: true,",
				"});",
				"manager.claimForWriting();",
				'process.stdout.write("held\\n");',
				"for await (const line of console) {",
				'	if (line === "close") break;',
				"}",
				"await manager.close();",
			].join("\n"),
		);
		const child = Bun.spawn([process.execPath, script, sessionFile, path.dirname(sessionFile)], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			// The live `process.env` (Bun.spawn defaults to the launch env), so
			// the other process meets this test's private session-owner leases.
			env: process.env,
		});
		const holder = new HoldingProcess(child);
		const reader = child.stdout.getReader();
		const { done, value } = await reader.read();
		reader.releaseLock();
		if (done || !new TextDecoder().decode(value).startsWith("held")) {
			throw new Error(`The holding process never claimed the journal: ${await new Response(child.stderr).text()}`);
		}
		return holder;
	}

	async close(): Promise<void> {
		this.#child.stdin.write("close\n");
		this.#child.stdin.end();
		await this.#child.exited;
	}
}

describe("a session this process is running is not a revivable transcript", () => {
	let registry: AgentRegistryApi;
	let bus: IrcBusApi;
	let lifecycle: AgentLifecycleApi;
	let revived: string[];
	const openManagers: SessionManager[] = [];
	const openSessions: AgentSession[] = [];
	// One auth store and model registry for the whole suite: every case only
	// needs a resolvable model behind `createAgentSession`, and a SQLite open
	// per case is the most expensive thing these tests would do.
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	/**
	 * A real session on `sessionFile`, built the way `omp --resume <file>` builds
	 * one: `createAgentSession` opens it, claims it as the journal its loop
	 * writes, and registers the agent. Tests that are about what the SDK wires
	 * up — the writer claim, and the ref following the journal — need the real
	 * construction, not a stand-in ref.
	 */
	async function createSessionOn(
		sessionFile: string,
		cwd: string,
		options?: { agentId?: string; expectedAgentRef?: AgentRef | null },
	): Promise<AgentSession> {
		const sessionManager = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			new FileSessionStorage(),
			{
				suppressBreadcrumb: true,
				throwIfMissing: true,
			},
		);
		openManagers.push(sessionManager);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			authStorage,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated(),
			agentId: options?.agentId,
			expectedAgentRef: options?.expectedAgentRef,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		openSessions.push(session);
		return session;
	}

	/**
	 * Run the lane transcript as this process's own session, the way
	 * `omp --resume <lane>.jsonl` does: open it, take the writer claim the way
	 * a session going live does (`createAgentSession`), and register it as the
	 * live main agent (or as `agentId`). It appends nothing — a restored pane
	 * nobody has typed into yet is the state this has to hold in.
	 */
	async function runLaneHere(laneFile: string, agentId = MAIN_AGENT_ID): Promise<FakeSession> {
		const manager = await SessionManager.open(laneFile, path.dirname(laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		manager.claimForWriting();
		const main = makeFakeSession();
		registry.register({
			id: agentId,
			displayName: agentId,
			kind: agentId === MAIN_AGENT_ID ? "main" : "sub",
			session: main.session,
			sessionFile: laneFile,
		});
		return main;
	}

	/** The transcript in `file` as another session's: its own id, and its own task. */
	async function asAnotherSession(file: string): Promise<string> {
		const id = await readSessionHeaderId(file);
		if (id === undefined) throw new Error(`Expected a session id in ${file}`);
		const text = await Bun.file(file).text();
		return text.replaceAll(id, Bun.randomUUIDv7()).replaceAll("lane task", "stored task");
	}

	/**
	 * A SQL store that holds `tree`'s transcripts under the paths of their
	 * files. The `Parked` row is the session in the file at its path; the `Lane`
	 * row is another session.
	 */
	async function storeTreeInSql(tree: Tree): Promise<{ storage: SqlSessionStorage } & AsyncDisposable> {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(tree.rootFile, await Bun.file(tree.rootFile).text());
		await storage.writeText(tree.laneFile, await asAnotherSession(tree.laneFile));
		await storage.writeText(tree.parkedFile, await Bun.file(tree.parkedFile).text());
		await storage.drain();
		return {
			storage,
			async [Symbol.asyncDispose]() {
				await storage.drain();
				await client.end();
			},
		};
	}

	/** Offers `tree`'s stored `Lane` or `Parked` transcript to restore, as a child of the main agent. */
	function restoreRow(tree: Tree, storage: SessionStorage, id: "Lane" | "Parked") {
		const sessionFile = id === "Lane" ? tree.laneFile : tree.parkedFile;
		return registerRestoreTranscript(
			registry,
			{ id, parentId: MAIN_AGENT_ID, sessionFile },
			tree.rootFile,
			storage,
			async () => undefined,
		);
	}

	/** Runs each path's action once, when `storage` first reads that path's metadata and before the read returns. */
	function onFirstMetadataRead(storage: SqlSessionStorage, actions: Map<string, () => Promise<unknown>>): void {
		const readTextSlices = storage.readTextSlices.bind(storage);
		storage.readTextSlices = async (file, ...rest) => {
			const action = actions.get(file);
			actions.delete(file);
			await action?.();
			return readTextSlices(file, ...rest);
		};
	}

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-live-session-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registry = AgentRegistry.global();
		bus = IrcBus.global();
		lifecycle = AgentLifecycleManager.global();
		revived = [];
		// Stands in for the real persisted reviver: records that a cold revive
		// was started for an id, which is the second agent loop this defect ran.
		lifecycle.setPersistedSubagentReviverFactory(
			async (ref: AgentRef) => {
				if (!ref.sessionFile) return undefined;
				const revive: AgentReviver = async () => {
					revived.push(ref.id);
					return makeFakeSession().session;
				};
				return revive;
			},
			() => 0,
		);
	});

	afterEach(async () => {
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	it("keeps the running session out of the roster scan and still restores its parked siblings", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-roster-");
		const tree = await buildTree(tempDir);
		await runLaneHere(tree.laneFile);

		await ensurePersistedRoster(registry, tree.laneFile);

		// One ref for one session: the roster lists it under the id it runs as.
		expect(registry.list().map(ref => ref.id)).toEqual([MAIN_AGENT_ID, "Parked"]);
		expect(
			registry
				.list()
				.filter(ref => ref.sessionFile === tree.laneFile)
				.map(ref => ref.id),
		).toEqual([MAIN_AGENT_ID]);
		// A transcript nothing here writes is still restored as a revivable peer.
		expect(registry.get("Parked")).toMatchObject({ status: "parked", session: null, sessionFile: tree.parkedFile });
	});

	it.each(["root", "nested", "held root storage"])(
		"orders a differently named hard-link journal alias (%s)",
		async placement => {
			using tempDir = TempDir.createSync("@omp-live-session-hard-link-");
			const tree = await buildTree(tempDir);
			const live = await runLaneHere(tree.laneFile);
			const unrelated = makeFakeSession();
			const aliasDir = path.join(tree.dir, "root", ...(placement === "nested" ? ["Parked"] : []));
			fs.mkdirSync(aliasDir, { recursive: true });
			const aliasFile = path.join(aliasDir, "JournalLink.jsonl");
			const unrelatedFile = path.join(tree.dir, "Unrelated.jsonl");
			fs.linkSync(tree.laneFile, aliasFile);
			fs.copyFileSync(tree.laneFile, unrelatedFile);
			expect(sessionJournalLiveness(aliasFile)).toBe("here");
			registry.register({ id: "Sender", displayName: "Sender", kind: "sub", session: null });
			registry.register({
				id: "Unrelated",
				displayName: "Unrelated",
				kind: "sub",
				session: unrelated.session,
				sessionFile: unrelatedFile,
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const storage = new FileSessionStorage();
			const owner = await SessionManager.open(tree.rootFile, tree.dir, storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			openManagers.push(owner);
			const discover = ensurePersistedRoster;
			const scan =
				placement !== "held root storage"
					? spyOn(persistedAgents, "ensurePersistedRoster").mockImplementation(async (...args) => {
							entered.resolve();
							await release.promise;
							return discover(...args);
						})
					: undefined;
			if (placement === "held root storage") {
				const exists = storage.exists.bind(storage);
				storage.exists = async file => {
					if (file === `${tree.dir}.jsonl`) {
						entered.resolve();
						await release.promise;
					}
					return exists(file);
				};
			}
			const jobs = new AsyncJobManager({});
			const write = new WriteTool({
				cwd: tree.dir,
				hasUI: false,
				settings: Settings.isolated(),
				taskDepth: 1,
				agentRegistry: registry,
				asyncJobManager: jobs,
				getAgentId: () => "Sender",
				getSessionFile: () => tree.rootFile,
				sessionManager: owner,
				getSessionSpawns: () => null,
			});
			const submit = async (target: string, body: string) => {
				const result = await write.execute(`message-${target}`, { path: `agent://${target}`, content: body });
				const id = result.details?.message?.jobId;
				const job = id === undefined ? undefined : jobs.getJob(id);
				if (!job) throw new Error(`Missing accepted job for ${target}`);
				return job;
			};
			try {
				await submit("JournalLink", "first");
				await entered.promise;
				expect(registry.get("JournalLink")).toBeUndefined();
				await submit(MAIN_AGENT_ID, "second");
				const other = await submit("Unrelated", "independent");
				await withTimeout(other.promise, 1_000, "Unrelated delivery did not settle during the roster hold");
				expect(unrelated.delivered.map(message => message.body)).toEqual(["independent"]);
				expect(live.delivered).toEqual([]);
			} finally {
				release.resolve();
				await jobs.waitForAll();
				await jobs.dispose();
				scan?.mockRestore();
			}
			expect(registry.get("JournalLink")?.id).toBe(MAIN_AGENT_ID);
			expect(live.delivered.map(message => message.body)).toEqual(["first", "second"]);
		},
	);

	it.each(["basename", "hard link", "hard link with held storage"] as const)(
		"orders a journal alias under an indexed-only root (%s)",
		async naming => {
			using tempDir = TempDir.createSync("@omp-virtual-message-root-");
			const source = await buildTree(tempDir);
			const rootFile = tempDir.join("virtual", "root.jsonl");
			const senderFile = tempDir.join("virtual", "root", "Sender.jsonl");
			const otherFile = tempDir.join("virtual", "root", "Other.jsonl");
			const alias = naming === "basename" ? "Lane" : "JournalLink";
			const journalFile = tempDir.join("virtual", "root", "Lane.jsonl");
			const aliasFile = tempDir.join("virtual", "root", `${alias}.jsonl`);
			const client = new SQL("sqlite::memory:");
			const storage = await SqlSessionStorage.create({ client });
			const jobs = new AsyncJobManager({});
			const entered = Promise.withResolvers<void>();
			const lookupEntered = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const discover = ensurePersistedRoster;
			const scan = spyOn(persistedAgents, "ensurePersistedRoster").mockImplementation(async (...args) => {
				entered.resolve();
				await release.promise;
				return discover(...args);
			});
			const compared = Promise.withResolvers<boolean>();
			const matchAlias = persistedAgents.persistedJournalAliasMatcher;
			const matcher = spyOn(persistedAgents, "persistedJournalAliasMatcher").mockImplementation((...args) => {
				const match = matchAlias(...args);
				if (!match) return undefined;
				return async journal => {
					const matches = await match(journal);
					if (journal === journalFile) compared.resolve(matches);
					return matches;
				};
			});
			const live = makeFakeSession();
			const other = makeFakeSession();
			registry.register({
				id: "Sender",
				displayName: "Sender",
				kind: "sub",
				session: null,
				sessionFile: senderFile,
			});
			registry.register({
				id: MAIN_AGENT_ID,
				displayName: "Canonical",
				kind: "main",
				session: live.session,
				sessionFile: journalFile,
			});
			registry.register({
				id: "Other",
				displayName: "Other",
				kind: "sub",
				session: other.session,
				sessionFile: otherFile,
			});
			const deps = { registry, senderId: "Sender", sessionFileHint: senderFile, storage };
			const submit = (to: string, message: string) => {
				const result = enqueueSend(jobs, deps, { to, message });
				const id = result.details?.jobId;
				const job = id === undefined ? undefined : jobs.getJob(id);
				if (!job) throw new Error(`Missing accepted job for ${to}`);
				return job;
			};
			let liveWriter: SessionManager | undefined;
			try {
				await storage.writeText(rootFile, await Bun.file(source.rootFile).text());
				await storage.writeText(senderFile, await Bun.file(source.parkedFile).text());
				const transcript = await Bun.file(source.laneFile).text();
				await storage.writeText(aliasFile, transcript);
				await Bun.write(journalFile, transcript);
				if (aliasFile !== journalFile) fs.linkSync(journalFile, aliasFile);
				liveWriter = await SessionManager.open(journalFile, path.dirname(journalFile), new FileSessionStorage(), {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				liveWriter.claimForWriting();
				expect(sessionJournalLiveness(aliasFile)).toBe("here");
				expect(await storage.exists(rootFile)).toBe(true);
				expect(fs.existsSync(rootFile)).toBe(false);
				if (naming === "hard link with held storage") {
					fs.copyFileSync(journalFile, otherFile);
					expect(sessionJournalLiveness(otherFile)).toBe("copy");
					const exists = storage.exists.bind(storage);
					storage.exists = async file => {
						if (file === rootFile) {
							lookupEntered.resolve();
							await releaseLookup.promise;
						}
						return exists(file);
					};
				}
				submit(alias, "first");
				await entered.promise;
				expect(registry.get(alias)).toBeUndefined();
				submit(MAIN_AGENT_ID, "second");
				if (naming === "hard link with held storage") {
					await withTimeout(lookupEntered.promise, 1_000, "The candidate alias did not query the stored root");
				}
				await withTimeout(submit("Other", "independent").promise, 1_000, "Unrelated message did not settle");
				expect(other.delivered.map(message => message.body)).toEqual(["independent"]);
				releaseLookup.resolve();
				expect(await withTimeout(compared.promise, 1_000, "The canonical journal was never compared")).toBe(true);
				expect(live.delivered).toEqual([]);
			} finally {
				releaseLookup.resolve();
				release.resolve();
				await jobs.waitForAll();
				await jobs.dispose();
				scan.mockRestore();
				matcher.mockRestore();
				await liveWriter?.close();
				await storage.drain();
				await client.end();
			}
			expect(registry.get(alias)?.id).toBe(MAIN_AGENT_ID);
			expect(live.delivered.map(message => message.body)).toEqual(["first", "second"]);
		},
	);

	it("gives a stored transcript's name to a session running the file at its path only when both are one session", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-scan-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		const main = await runLaneHere(tree.laneFile);
		await runLaneHere(tree.parkedFile, "Pane");

		await ensurePersistedRoster(registry, tree.rootFile, store.storage);

		expect(registry.get("Lane")).toMatchObject({
			id: "Lane",
			status: "parked",
			session: null,
			sessionFile: tree.laneFile,
			activity: "stored task",
		});
		expect(registry.get(MAIN_AGENT_ID)?.session).toBe(main.session);
		expect(registry.get("Parked")?.id).toBe("Pane");
	});

	it("restores a stored transcript unless the session running the file at its path is that session", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-restore-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		const main = await runLaneHere(tree.laneFile);
		await runLaneHere(tree.parkedFile, "Pane");

		expect(await restoreRow(tree, store.storage, "Lane")).toMatchObject({
			id: "Lane",
			status: "parked",
			session: null,
			activity: "stored task",
		});
		expect(registry.get(MAIN_AGENT_ID)?.session).toBe(main.session);
		expect(await restoreRow(tree, store.storage, "Parked")).toBeUndefined();
		expect(registry.get("Parked")).toBeUndefined();
	});

	it("revives a stored transcript once unless the session running the file at its path is that session", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-revive-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		for (const [id, sessionFile] of [
			["Lane", tree.laneFile],
			["Parked", tree.parkedFile],
		] as const) {
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile,
				status: "parked",
				storage: store.storage,
			});
		}
		const main = await runLaneHere(tree.laneFile);
		const pane = await runLaneHere(tree.parkedFile, "Pane");

		// Two callers at once: both wait for the row's id, and one revive answers both.
		const [first, second] = await Promise.all([lifecycle.ensureLive("Lane"), lifecycle.ensureLive("Lane")]);

		expect(revived).toEqual(["Lane"]);
		expect(second).toBe(first);
		expect(registry.get("Lane")).toMatchObject({ id: "Lane", session: first });
		expect(registry.get(MAIN_AGENT_ID)?.session).toBe(main.session);
		expect(await lifecycle.ensureLive("Parked")).toBe(pane.session);
		expect(revived).toEqual(["Lane"]);
	});

	it("asks by the row's id again when sessions take the files at stored paths while a scan reads the rows", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-scan-race-");
		const tree = await buildTree(tempDir);
		const advisorFile = await writeTranscript(path.join(tree.dir, "root"), "__advisor", tree.dir);
		await using store = await storeTreeInSql(tree);
		await store.storage.writeText(advisorFile, await Bun.file(advisorFile).text());
		const taken = new Map([
			[tree.laneFile, () => runLaneHere(tree.laneFile)],
			[tree.parkedFile, () => runLaneHere(tree.parkedFile, "Pane")],
			[advisorFile, () => runLaneHere(advisorFile, "AdvisorPane")],
		]);
		onFirstMetadataRead(store.storage, taken);

		await registerPersistedSubagents(registry, tree.rootFile, { hydrateHistory: false, storage: store.storage });

		expect(taken.size).toBe(0);
		expect(registry.get("Lane")).toMatchObject({ id: "Lane", status: "parked", activity: "stored task" });
		expect(registry.get("Parked")?.id).toBe("Pane");
		expect(registry.get(`${MAIN_AGENT_ID}/advisor`)).toBeUndefined();
	});

	it("asks by the row's id again when sessions take the files at stored paths while a restore reads the rows", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-restore-race-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		const taken = new Map([
			[tree.laneFile, () => runLaneHere(tree.laneFile)],
			[tree.parkedFile, () => runLaneHere(tree.parkedFile, "Pane")],
		]);
		onFirstMetadataRead(store.storage, taken);

		expect(await restoreRow(tree, store.storage, "Lane")).toMatchObject({ id: "Lane", status: "parked" });
		expect(await restoreRow(tree, store.storage, "Parked")).toBeUndefined();
		expect(taken.size).toBe(0);
		expect(registry.get("Parked")).toBeUndefined();
	});

	it.each(["Lane", "__advisor"])(
		"registers no ref for the %s row when it becomes the running session's while a scan reads its metadata",
		async name => {
			using tempDir = TempDir.createSync("@omp-live-session-row-becomes-");
			const tree = await buildTree(tempDir);
			const file =
				name === "Lane" ? tree.laneFile : await writeTranscript(path.dirname(tree.laneFile), name, tree.dir);
			await using store = await storeTreeInSql(tree);
			const running = await Bun.file(file).text();
			await store.storage.writeText(file, await asAnotherSession(file));
			await runLaneHere(file);
			const changes = new Map([[file, () => store.storage.writeText(file, running)]]);
			onFirstMetadataRead(store.storage, changes);

			await registerPersistedSubagents(registry, tree.rootFile, { hydrateHistory: false, storage: store.storage });

			expect(changes.size).toBe(0);
			expect(
				registry
					.list()
					.filter(ref => ref.sessionFile === file)
					.map(ref => ref.id),
			).toEqual([MAIN_AGENT_ID]);
		},
	);

	it("latches no parked ref whose row becomes the running session's while a scan looks up vibe children", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-becomes-vibe-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		const { storage } = store;
		// Another owner's agent holds the bare name, so this owner's `Lane` is parked under its qualified id, and the
		// scan looks the bare name up among the vibe children before it latches that ref.
		const parkedId = qualifyPersistedAgentId("Owner", "Lane");
		registry.register({ id: "Lane", displayName: "Lane", kind: "sub", session: makeFakeSession().session });
		registry.register({
			id: parkedId,
			displayName: "Lane",
			kind: "sub",
			parentId: "Owner",
			session: null,
			sessionFile: tree.laneFile,
			status: "parked",
			storage,
		});
		const running = await Bun.file(tree.laneFile).text();
		await runLaneHere(tree.laneFile);
		let changed = false;
		const readChunks = storage.readChunks.bind(storage) as (...args: unknown[]) => AsyncIterable<Uint8Array>;
		spyOn(storage, "readChunks").mockImplementation(async function* (...args: unknown[]) {
			if (args[0] === tree.rootFile && !changed) {
				changed = true;
				await storage.writeText(tree.laneFile, running);
			}
			yield* readChunks(...args);
		});
		const owned = new Map<string, string>();

		await registerPersistedSubagents(registry, tree.rootFile, {
			hydrateHistory: false,
			rootParentId: "Owner",
			storage,
			owned,
		});

		expect(changed).toBe(true);
		expect(owned.has(parkedId)).toBe(false);
	});

	it("restores no ref for a row that becomes the running session's while the restore reads its metadata", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-becomes-restore-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		const running = await Bun.file(tree.laneFile).text();
		await runLaneHere(tree.laneFile);
		const changes = new Map([[tree.laneFile, () => store.storage.writeText(tree.laneFile, running)]]);
		onFirstMetadataRead(store.storage, changes);

		expect(await restoreRow(tree, store.storage, "Lane")).toBeUndefined();
		expect(changes.size).toBe(0);
		expect(registry.get("Lane")).toBeUndefined();
	});

	it("reaches the session running a stored transcript that moved while a revive read the id at its old path", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-moves-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		const { storage } = store;
		const movedDir = tempDir.join("moved");
		const movedFile = await writeTranscript(movedDir, "Lane", tree.dir);
		await storage.writeText(movedFile, await Bun.file(movedFile).text());
		await runLaneHere(tree.laneFile);
		const pane = await runLaneHere(movedFile, "Pane");
		const lane = registry.register({
			id: "Lane",
			displayName: "Lane",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: tree.laneFile,
			status: "parked",
			storage,
		});
		const readStoredSlices = storage.readStoredSlices.bind(storage);
		storage.readStoredSlices = async (file, ...rest) => {
			const slices = await readStoredSlices(file, ...rest);
			if (file === tree.laneFile) {
				await storage.unlink(file);
				registry.relocateTranscripts(path.dirname(file), movedDir);
			}
			return slices;
		};

		expect(await lifecycle.ensureLive("Lane")).toBe(pane.session);
		expect(lane.sessionFile).toBe(movedFile);
		expect(revived).toEqual([]);
	});

	it("registers a row that stops being the running session's while a scan reads its metadata", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-leaves-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		const { storage } = store;
		const row = await storage.readText(tree.laneFile);
		const next = await asAnotherSession(tree.laneFile);
		await runLaneHere(tree.laneFile);
		const changes = new Map([
			[
				tree.laneFile,
				async () => {
					// The row's own session replaces the one running the file, and then the row takes a third one.
					for (const manager of openManagers.splice(0)) await manager.close();
					registry.unregister(MAIN_AGENT_ID);
					await Bun.write(tree.laneFile, row);
					await runLaneHere(tree.laneFile);
					await storage.writeText(tree.laneFile, next);
				},
			],
		]);
		onFirstMetadataRead(storage, changes);

		await registerPersistedSubagents(registry, tree.rootFile, { hydrateHistory: false, storage });

		expect(changes.size).toBe(0);
		expect(registry.get("Lane")).toMatchObject({ id: "Lane", status: "parked", activity: "stored task" });
	});

	it("reads a row's session id only at the path of a file a session here runs", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-reads-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		const reads: string[] = [];
		const storage = new Proxy(store.storage, {
			get(target, key) {
				const value: unknown = Reflect.get(target, key, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (String(key).startsWith("read")) reads.push(`${path.basename(String(args[0]))} ${String(key)}`);
					return Reflect.apply(value, target, args);
				};
			},
		});
		const readsOf = async (work: () => Promise<unknown>) => {
			reads.length = 0;
			await work();
			return reads.toSorted();
		};
		await runLaneHere(tree.laneFile);

		expect(
			await readsOf(() => registerPersistedSubagents(registry, tree.rootFile, { hydrateHistory: false, storage })),
		).toEqual([
			// The id of the one row whose path a session here writes, for each of the scan's questions about it.
			"Lane.jsonl readStoredSlices",
			"Lane.jsonl readStoredSlices",
			"Lane.jsonl readStoredSlices",
			"Lane.jsonl readTextSlices",
			"Parked.jsonl readTextSlices",
			"root.jsonl readChunks",
			"root.jsonl readStoredSlices",
		]);
		registry.unregister("Parked");
		expect(await readsOf(() => restoreRow(tree, storage, "Parked"))).toEqual(["Parked.jsonl readTextSlices"]);
		expect(await readsOf(() => lifecycle.ensureLive("Parked"))).toEqual([]);
		expect(revived).toEqual(["Parked"]);
	});

	it("resolves the running session's transcript name to it for messages, hub focus and task resume", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-name-");
		const tree = await buildTree(tempDir);
		const main = await runLaneHere(tree.laneFile);
		const before = await leaves(tree.laneFile);
		await ensurePersistedRoster(registry, tree.laneFile);

		// The name a peer, the Agent Hub and a `task` resume all resolve.
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		// `task` resume (runSubagentFollowUpTurn) and Agent Hub focus both start
		// here, and answered `Unknown agent "Lane"` before this.
		expect(await lifecycle.ensureLive("Lane")).toBe(main.session);
		expect(revived).toEqual([]);
		// Agent Hub focus: the running session is the view, so focusing the name
		// it answers to returns to main instead of attaching a second view.
		const focus = new SessionFocusController({} as InteractiveModeContext, registry, () => lifecycle);
		await focus.focusAgent("Lane");
		expect(focus.focusedAgentId).toBeUndefined();
		// Nothing reopened the journal to get there.
		expect(await leaves(tree.laneFile)).toBe(before);
	});

	it("binds the transcript name to the session that adopted it through a session switch", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-switch-");
		const tree = await buildTree(tempDir);
		const session = await createSessionOn(tree.rootFile, tempDir.path());
		// `switchSession` — the resume picker, the extension API, RPC
		// `switch_session`, an ACP load — hands this running loop another
		// transcript, with nothing written into it yet.
		expect(await session.switchSession(tree.laneFile)).toBe(true);
		const before = await leaves(tree.laneFile);

		await ensurePersistedRoster(registry, tree.laneFile);

		// The agent's ref follows the journal its loop writes, so the name the
		// roster derives from that transcript answers for the running session
		// instead of offering a revivable ghost of it.
		expect(path.resolve(registry.get(MAIN_AGENT_ID)?.sessionFile ?? "")).toBe(path.resolve(tree.laneFile));
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(revived).toEqual([]);
		expect(await leaves(tree.laneFile)).toBe(before);
	});

	it("stops answering for a transcript the running session switched away from", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-switch-away-");
		const tree = await buildTree(tempDir);
		const session = await createSessionOn(tree.laneFile, tempDir.path());
		await ensurePersistedRoster(registry, tree.laneFile);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);

		expect(await session.switchSession(tree.parkedFile)).toBe(true);
		await ensurePersistedRoster(registry, tree.parkedFile);

		// The session moved on; `Lane` is the transcript it left, and a peer
		// naming it means that transcript, not whatever its reader runs now.
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null, sessionFile: tree.laneFile });
		const receipt = await bus.send({ from: "Worker", to: "Lane", body: "ping" });
		expect(receipt.outcome).toBe("revived");
		expect(revived).toEqual(["Lane"]);
	});

	it("delivers a worker's message for the running session to it instead of reviving a second loop", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-send-");
		const tree = await buildTree(tempDir);
		const main = await runLaneHere(tree.laneFile);
		registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: makeFakeSession().session,
			sessionFile: path.join(tree.dir, "root", "Worker.jsonl"),
		});
		await ensurePersistedRoster(registry, tree.laneFile);
		const before = await leaves(tree.laneFile);

		const receipt = await bus.send({ from: "Worker", to: "Lane", body: "status?" });

		expect(receipt.outcome).toBe("injected");
		expect(receipt.to).toBe(MAIN_AGENT_ID);
		expect(main.delivered.map(msg => msg.body)).toEqual(["status?"]);
		expect(revived).toEqual([]);
		expect(await leaves(tree.laneFile)).toBe(before);
		expect(jsonlFilesIn(path.join(tree.dir, "root"))).toEqual(["Lane.jsonl", "Parked.jsonl"]);
	});

	it("refuses the running session's own message to its transcript name", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-self-send-");
		const tree = await buildTree(tempDir);
		const main = await runLaneHere(tree.laneFile);
		await ensurePersistedRoster(registry, tree.laneFile);

		const receipt = await bus.send({ from: MAIN_AGENT_ID, to: "Lane", body: "hello me" });

		expect(receipt).toMatchObject({ to: "Lane", outcome: "failed" });
		expect(receipt.error).toContain("own transcript");
		expect(main.delivered).toEqual([]);
		expect(revived).toEqual([]);
	});

	it("routes to the running session even when a ref for its transcript is already registered", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-stale-ref-");
		const tree = await buildTree(tempDir);
		const main = await runLaneHere(tree.laneFile);
		// What a scan that ran before this process took the journal leaves
		// behind, and what re-registration after a kill recreates.
		registry.register({
			id: "Lane",
			displayName: "Lane",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: tree.laneFile,
			status: "parked",
		});
		const before = await leaves(tree.laneFile);

		const receipt = await bus.send({ from: "Worker", to: "Lane", body: "ping" });

		expect(receipt.outcome).toBe("injected");
		expect(main.delivered.map(msg => msg.body)).toEqual(["ping"]);
		expect(revived).toEqual([]);
		expect(await leaves(tree.laneFile)).toBe(before);
		// Reaching the live session repairs the registry: the dead ref is gone
		// and the name answers for the agent that received the message.
		expect(registry.list().map(ref => ref.id)).toEqual([MAIN_AGENT_ID]);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
	});

	it("still revives a parked subagent no session here is running", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-other-");
		const tree = await buildTree(tempDir);
		await runLaneHere(tree.laneFile);
		await ensurePersistedRoster(registry, tree.laneFile);

		const receipt = await bus.send({ from: "Worker", to: "Parked", body: "resume" });

		expect(receipt.outcome).toBe("revived");
		expect(revived).toEqual(["Parked"]);
	});

	it("offers no copy of a running session's transcript, and says what to do with it", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-copy-");
		const tree = await buildTree(tempDir);
		await runLaneHere(tree.laneFile);
		// A plain copy of a live transcript carries its session id, so a second
		// loop on it would be a second loop under that id.
		const copyFile = path.join(tree.dir, "root", "Copy.jsonl");
		fs.copyFileSync(tree.laneFile, copyFile);

		await ensurePersistedRoster(registry, tree.laneFile);
		const receipt = await bus.send({ from: "Worker", to: "Copy", body: "resume" });

		expect(registry.get("Copy")).toBeUndefined();
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("copy of the transcript this session is running");
		expect(receipt.error).toContain(`omp --resume ${copyFile}`);
		expect(revived).toEqual([]);
	});

	it("restores the copy once the session that held its id has closed", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-copy-free-");
		const tree = await buildTree(tempDir);
		await runLaneHere(tree.laneFile);
		const copyFile = path.join(tree.dir, "root", "Copy.jsonl");
		fs.copyFileSync(tree.laneFile, copyFile);
		await ensurePersistedRoster(registry, tree.laneFile);
		expect(registry.get("Copy")).toBeUndefined();

		for (const manager of openManagers.splice(0)) await manager.close();
		registry.unregister(MAIN_AGENT_ID);
		// The call answers at once; the re-scan the freed copy starts restores it.
		await ensurePersistedRoster(registry, tree.laneFile);
		await waitForPersistedRosterRefresh(registry);

		expect(registry.get("Copy")).toMatchObject({ status: "parked", session: null, sessionFile: copyFile });
	});

	/**
	 * What a cold revive does to the journal before its session exists:
	 * `createAgentSession` opens the transcript and claims it as its writer,
	 * and only then attaches the session to the ref. A liveness probe during
	 * that window sees a claimed journal with no live ref behind it, which is
	 * this process's own revive, not a foreign session.
	 */
	function gatedReviver(sessionFile: string): { started: Promise<void>; release: () => void; sessions: number } {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const state = { started: started.promise, release: () => gate.resolve(), sessions: 0 };
		lifecycle.setPersistedSubagentReviverFactory(
			async (ref: AgentRef) => {
				if (ref.sessionFile !== sessionFile) return undefined;
				const revive: AgentReviver = async () => {
					const manager = await SessionManager.open(
						sessionFile,
						path.dirname(sessionFile),
						new FileSessionStorage(),
						{
							suppressBreadcrumb: true,
							throwIfMissing: true,
						},
					);
					openManagers.push(manager);
					manager.claimForWriting();
					started.resolve();
					await gate.promise;
					state.sessions++;
					revived.push(ref.id);
					return makeFakeSession().session;
				};
				return revive;
			},
			() => 0,
		);
		return state;
	}

	it("joins a revive in flight instead of reading its claim as a live session", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-revive-race-");
		const tree = await buildTree(tempDir);
		await runLaneHere(tree.laneFile);
		await ensurePersistedRoster(registry, tree.laneFile);
		const reviver = gatedReviver(tree.parkedFile);

		const first = lifecycle.ensureLive("Parked");
		await reviver.started;
		const second = lifecycle.ensureLive("Parked");
		reviver.release();

		expect(await second).toBe(await first);
		expect(reviver.sessions).toBe(1);
		expect(revived).toEqual(["Parked"]);
	});

	it("leaves a ref alone while this process is opening its transcript", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-scan-race-");
		const tree = await buildTree(tempDir);
		await runLaneHere(tree.laneFile);
		await ensurePersistedRoster(registry, tree.laneFile);
		const parked = registry.get("Parked");
		const reviver = gatedReviver(tree.parkedFile);

		const revive = lifecycle.ensureLive("Parked");
		await reviver.started;
		// A peer send mid-revive re-scans the tree; the ref being revived must
		// survive it, or the revive fails and the agent disappears.
		await ensurePersistedRoster(registry, tree.laneFile);
		expect(registry.get("Parked")).toBe(parked);
		reviver.release();

		expect(await revive).toBeTruthy();
		expect(registry.get("Parked")?.session).toBeTruthy();
	});

	/**
	 * Run a roster scan that meets a session taking the lane journal in the
	 * middle of its read of that transcript. For a transcript the scan
	 * registers, the tombstone probe runs after the scan asked who holds the
	 * journal and before the scan derives anything from the answer, so landing
	 * the claim there is deterministic. The real race is a resume starting
	 * while a peer's send re-scans a tree.
	 */
	async function scanWithAClaimLandingInTheRead(
		tree: Tree,
		scan: () => Promise<unknown> = () => ensurePersistedRoster(registry, tree.rootFile),
	): Promise<void> {
		let taken = false;
		const access = fs.promises.access;
		const spy = spyOn(fs.promises, "access").mockImplementation(async (target, mode) => {
			if (!taken && String(target) === `${tree.laneFile}.tombstone`) {
				taken = true;
				await runLaneHere(tree.laneFile);
			}
			return access(target, mode);
		});
		try {
			await scan();
		} finally {
			spy.mockRestore();
		}
	}

	it("registers no parked ref for a journal a session took while the scan was reading it", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-claim-race-");
		const tree = await buildTree(tempDir);

		await scanWithAClaimLandingInTheRead(tree);

		// The transcript's name belongs to the session running it, and no
		// `parked` ref stands on a live journal.
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(
			registry
				.list()
				.map(ref => ref.id)
				.sort(),
		).toEqual([MAIN_AGENT_ID, "Parked"]);
		// And the latch does not keep a phantom: a scan that reuses it answers
		// the same, so a peer's message reaches the session, not a revive.
		await ensurePersistedRoster(registry, tree.rootFile);
		const receipt = await bus.send({ from: "Worker", to: "Lane", body: "ping" });
		expect(receipt.outcome).toBe("injected");
		expect(revived).toEqual([]);
	});

	it("drops a parked ref it already holds once a session takes that journal", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-latch-race-");
		const tree = await buildTree(tempDir);
		// A scan with nothing running leaves `Lane` as a parked transcript, so
		// the next full scan of the tree meets a ref it registered itself. A
		// claim that landed before that scan reached `Lane` gives the name to
		// the session running it.
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });

		await runLaneHere(tree.laneFile);
		await registerPersistedSubagents(registry, tree.rootFile, { hydrateHistory: false });

		// The scan must not latch the parked ref onto the journal that went
		// live: the name belongs to the session running it.
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(revived).toEqual([]);
	});

	for (const alias of ["symlink", "hard link"] as const) {
		it(`gives a held ref's name to a session that claims its journal through a ${alias}, once the re-scan the next roster call starts has ended`, async () => {
			using tempDir = TempDir.createSync("@omp-live-session-latch-claim-alias-");
			const tree = await buildTree(tempDir);
			await ensurePersistedRoster(registry, tree.rootFile);
			expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
			// The session reaches the same journal by another path: the roster
			// must still see that its parked transcript is being written.
			const aliasFile = tempDir.join("alias.jsonl");
			if (alias === "symlink") fs.symlinkSync(tree.laneFile, aliasFile);
			else fs.linkSync(tree.laneFile, aliasFile);
			const manager = await SessionManager.open(aliasFile, path.dirname(aliasFile), new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			openManagers.push(manager);
			manager.claimForWriting();
			registry.register({
				id: MAIN_AGENT_ID,
				displayName: "Main",
				kind: "main",
				session: makeFakeSession().session,
				sessionFile: aliasFile,
			});
			await ensurePersistedRoster(registry, tree.rootFile);
			await waitForPersistedRosterRefresh(registry);
			expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
			expect(revived).toEqual([]);
		}, 30_000);
	}

	it("gives a held ref's name to a session that attaches after a roster call, once a re-scan after the next writer change here has ended", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-latch-claim-attach-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
		// A session start or a revive claims the journal before its session
		// attaches, and a re-scan that ends in between has no live ref to bind.
		// The attach changes no journal writer; the next writer that starts,
		// stops or moves here starts a re-scan, and that re-scan binds.
		const manager = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		manager.claimForWriting();
		await ensurePersistedRoster(registry, tree.rootFile);
		await waitForPersistedRosterRefresh(registry);
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "Main",
			kind: "main",
			session: makeFakeSession().session,
			sessionFile: tree.laneFile,
		});
		const otherFile = await writeTranscript(tempDir.join("elsewhere"), "Other", tree.dir);
		const other = await SessionManager.open(otherFile, path.dirname(otherFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(other);
		other.claimForWriting();
		await ensurePersistedRoster(registry, tree.rootFile);
		await waitForPersistedRosterRefresh(registry);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(revived).toEqual([]);
	}, 30_000);

	it("gives a held ref's name to a session that claims, through a symlink, a journal atomically replaced since a roster call", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-latch-claim-replaced-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
		// An unrelated writer here makes a roster call while Lane's journal has
		// its first inode.
		const otherFile = await writeTranscript(tempDir.join("elsewhere"), "Other", tree.dir);
		const other = await SessionManager.open(otherFile, path.dirname(otherFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(other);
		other.claimForWriting();
		await ensurePersistedRoster(registry, tree.rootFile);
		await waitForPersistedRosterRefresh(registry);
		// The journal is replaced at its path (same session, new inode), and a
		// session claims it through a symlink.
		const replacement = `${tree.laneFile}.tmp`;
		fs.copyFileSync(tree.laneFile, replacement);
		fs.renameSync(replacement, tree.laneFile);
		const aliasFile = tempDir.join("alias.jsonl");
		fs.symlinkSync(tree.laneFile, aliasFile);
		const manager = await SessionManager.open(aliasFile, path.dirname(aliasFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		manager.claimForWriting();
		expect(sessionJournalLiveness(tree.laneFile)).toBe("here");
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "Main",
			kind: "main",
			session: makeFakeSession().session,
			sessionFile: aliasFile,
		});
		await ensurePersistedRoster(registry, tree.rootFile);
		await waitForPersistedRosterRefresh(registry);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(revived).toEqual([]);
	}, 30_000);

	it("gives a held ref's name to the session that claims the root journal when the ref's transcript is a hard link of it", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-latch-root-link-");
		const tree = await buildTree(tempDir);
		fs.rmSync(tree.laneFile);
		fs.linkSync(tree.rootFile, tree.laneFile);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
		const manager = await SessionManager.open(tree.rootFile, path.dirname(tree.rootFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		manager.claimForWriting();
		expect(sessionJournalLiveness(tree.laneFile)).toBe("here");
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "Main",
			kind: "main",
			session: makeFakeSession().session,
			sessionFile: tree.rootFile,
		});
		await ensurePersistedRoster(registry, tree.rootFile);
		await waitForPersistedRosterRefresh(registry);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(revived).toEqual([]);
	}, 30_000);

	for (const after of ["ends", "is followed by another session on its journal"] as const) {
		it(`restores a transcript the scan skipped once the session that attached under its own name ${after}`, async () => {
			using tempDir = TempDir.createSync("@omp-live-session-same-id-attach-");
			const tree = await buildTree(tempDir);
			// A revive claims Lane's journal before the first scan, so the scan
			// skips it; its session then attaches under Lane's own name.
			const manager = await SessionManager.open(
				tree.laneFile,
				path.dirname(tree.laneFile),
				new FileSessionStorage(),
				{
					suppressBreadcrumb: true,
					throwIfMissing: true,
				},
			);
			manager.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile);
			expect(registry.get("Lane")).toBeUndefined();
			registry.register({
				id: "Lane",
				displayName: "Lane",
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: makeFakeSession().session,
				sessionFile: tree.laneFile,
			});
			await ensurePersistedRoster(registry, tree.rootFile);
			await manager.close();
			registry.unregister("Lane");
			if (after === "ends") {
				await ensurePersistedRoster(registry, tree.rootFile);
				await waitForPersistedRosterRefresh(registry);
				expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null, sessionFile: tree.laneFile });
				return;
			}
			const again = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			openManagers.push(again);
			again.claimForWriting();
			registry.register({
				id: MAIN_AGENT_ID,
				displayName: "Main",
				kind: "main",
				session: makeFakeSession().session,
				sessionFile: tree.laneFile,
			});
			await ensurePersistedRoster(registry, tree.rootFile);
			await waitForPersistedRosterRefresh(registry);
			expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
			expect(revived).toEqual([]);
		}, 30_000);
	}

	it("does not list an advisor transcript whose journal a session takes while the scan reads it", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-advisor-claim-");
		const tree = await buildTree(tempDir);
		const advisorFile = await writeTranscript(path.dirname(tree.laneFile), "__advisor", tree.dir);
		const manager = await SessionManager.open(advisorFile, path.dirname(advisorFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		// The scan asks who holds the advisor journal, then reads its metadata.
		// A session that claims the journal in the microtask after that first
		// ask is writing it before the scan registers anything: the scan must
		// ask again after the read and list no parked advisor.
		let armed = true;
		let claiming = false;
		const realOpenSync = fs.openSync;
		const open = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (armed && !claiming && String(target) === advisorFile) {
				armed = false;
				queueMicrotask(() => {
					claiming = true;
					try {
						manager.claimForWriting();
					} finally {
						claiming = false;
					}
				});
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		try {
			await registerPersistedSubagents(registry, tree.rootFile, { hydrateHistory: false });
		} finally {
			open.mockRestore();
		}
		expect(armed).toBe(false);
		expect(registry.list().filter(ref => ref.sessionFile === advisorFile)).toEqual([]);
	}, 30_000);

	/**
	 * Run a scan of `tree` and report, for each time it latched `Lane`, whether
	 * it did so on the liveness answer it had just read, with no task in
	 * between. Each read of `Lane`'s journal (the liveness probe opens it)
	 * queues a microtask; a latch after that microtask ran used an answer a
	 * session could have overturned. When `claimAtProbe` is set, the microtask
	 * queued by that read of `Lane` claims the journal for a live `Main`.
	 */
	async function latchesOfLane(tree: Tree, claimAtProbe?: number, storage?: SessionStorage): Promise<boolean[]> {
		const manager = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		let probes = 0;
		let answerCurrent = false;
		// The claim opens the journal too; that open is not a probe of the scan.
		let claiming = false;
		const realOpenSync = fs.openSync;
		const open = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (!claiming && String(target) === tree.laneFile) {
				probes++;
				const probe = probes;
				answerCurrent = true;
				queueMicrotask(() => {
					answerCurrent = false;
					if (probe !== claimAtProbe) return;
					claiming = true;
					try {
						manager.claimForWriting();
					} finally {
						claiming = false;
					}
					registry.register({
						id: MAIN_AGENT_ID,
						displayName: "Main",
						kind: "main",
						session: makeFakeSession().session,
						sessionFile: tree.laneFile,
					});
				});
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		const latches: boolean[] = [];
		const owned = new Map<string, string>();
		const realSet = owned.set.bind(owned);
		owned.set = (id: string, sessionFile: string) => {
			if (id === "Lane") latches.push(answerCurrent);
			return realSet(id, sessionFile);
		};
		try {
			await registerPersistedSubagents(registry, tree.rootFile, { hydrateHistory: false, owned, storage });
		} finally {
			open.mockRestore();
		}
		return latches;
	}

	it("gives a held ref's name to a session that takes the journal just after the scan asked, at the next scan", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-latch-microtask-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
		// The scan asks who holds `Lane` on entry. A session that claims the
		// journal in the microtask after that read finds the scan's decision
		// already made on a free journal: the scan awaits nothing between an
		// answer and the decision that rests on it.
		expect(await latchesOfLane(tree, 1)).toEqual([true]);
		// The next scan meets the journal held here and gives the name to the
		// session running it.
		await registerPersistedSubagents(registry, tree.rootFile, { hydrateHistory: false });
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(revived).toEqual([]);
	});

	it("gives a held ref's name to a session that claims its journal, once the re-scan the next roster call starts has ended", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-latch-claim-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
		// A session in this process claims `Lane`'s journal after the roster's
		// last scan. The parked ref keeps its id and path, so nothing the latch
		// compared changes; the re-scan the next roster call starts must still
		// give the name to the session running the journal, not offer the
		// transcript as parked.
		const manager = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		manager.claimForWriting();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "Main",
			kind: "main",
			session: makeFakeSession().session,
			sessionFile: tree.laneFile,
		});
		await ensurePersistedRoster(registry, tree.rootFile);
		await waitForPersistedRosterRefresh(registry);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(revived).toEqual([]);
	}, 30_000);

	it("scans exactly once more for two writer changes during a background re-scan", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-coalesce-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		const open = async (name: string): Promise<SessionManager> => {
			const file = await writeTranscript(tempDir.join("elsewhere"), name, tree.dir);
			const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			openManagers.push(manager);
			return manager;
		};
		const first = await open("First");
		const second = await open("Second");
		const rootDir = tree.rootFile.slice(0, -".jsonl".length);
		let listings = 0;
		let changed = false;
		const realListFilesSync = FileSessionStorage.prototype.listFilesSync;
		const list = spyOn(FileSessionStorage.prototype, "listFilesSync").mockImplementation(function (
			this: FileSessionStorage,
			...args: Parameters<typeof realListFilesSync>
		) {
			if (args[0] === rootDir) {
				listings++;
				if (!changed) {
					// Two writer changes while the background re-scan runs: a
					// claim and its release.
					changed = true;
					second.claimForWriting()();
				}
			}
			return Reflect.apply(realListFilesSync, this, args);
		} as typeof realListFilesSync);
		try {
			// One writer change: the call answers at once and starts a re-scan.
			first.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile);
			await waitForPersistedRosterRefresh(registry);
			expect(changed).toBe(true);
			expect(listings).toBe(2);
			// Nothing changed since that second scan started: no more scans.
			await ensurePersistedRoster(registry, tree.rootFile);
			await waitForPersistedRosterRefresh(registry);
			expect(listings).toBe(2);
		} finally {
			list.mockRestore();
		}
	}, 30_000);

	it("waits for a background re-scan whose latch a later roster call dropped", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-dropped-");
		const tree = await buildTree(tempDir);
		// A storage whose directory loads wait at a gate holds a scan in place,
		// and whose root lookup says when a roster call has passed it.
		const storage: SessionStorage = new FileSessionStorage();
		let gate = Promise.withResolvers<void>();
		gate.resolve();
		storage.load = async () => {
			await gate.promise;
		};
		const realExists = storage.exists.bind(storage);
		let looked = Promise.withResolvers<void>();
		storage.exists = async file => {
			const found = await realExists(file);
			looked.resolve();
			return found;
		};
		await ensurePersistedRoster(registry, tree.rootFile, storage);
		const otherFile = await writeTranscript(tempDir.join("elsewhere"), "Other", tree.dir);
		const other = await SessionManager.open(otherFile, path.dirname(otherFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(other);
		gate = Promise.withResolvers<void>();
		// A writer change: the call answers at once, and its re-scan waits at the gate.
		other.claimForWriting();
		await ensurePersistedRoster(registry, tree.rootFile, storage);
		// A ref the scan restored goes away: the next call drops the latch and
		// scans behind that re-scan.
		expect(registry.unregister("Parked")).toBe(true);
		looked = Promise.withResolvers<void>();
		const blocking = ensurePersistedRoster(registry, tree.rootFile, storage);
		await looked.promise;
		await Bun.sleep(0);
		let waited = false;
		const waiting = waitForPersistedRosterRefresh(registry).then(() => {
			waited = true;
		});
		await Bun.sleep(20);
		expect(waited).toBe(false);
		gate.resolve();
		await waiting;
		await blocking;
		expect(registry.get("Parked")).toMatchObject({ status: "parked", session: null });
	}, 30_000);

	it("answers a call after a writer change while that call's re-scan is held", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-answers-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const other = await unrelatedWriter(tempDir, "Other", tree.dir);
		openManagers.push(other);
		gated.hold();
		other.claimForWriting();
		const call = ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const answer = await Promise.race([call, Bun.sleep(5_000).then(() => "held")]);
		gated.release();
		await call;
		await waitForPersistedRosterRefresh(registry);
		expect(answer).toBe(tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
	}, 30_000);

	it("joins the root's held background re-scan when a ref it restored goes away, and scans no more", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-join-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const other = await unrelatedWriter(tempDir, "Other", tree.dir);
		openManagers.push(other);
		const listings = countRootListings(tree.rootFile);
		try {
			gated.hold();
			other.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			// A ref the latch restored goes away while its re-scan is held: the
			// next call waits for that re-scan, which restores the ref.
			expect(registry.unregister("Parked")).toBe(true);
			const stale = ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			await Bun.sleep(20);
			gated.release();
			await stale;
			expect(registry.get("Parked")).toMatchObject({ status: "parked", session: null });
			await waitForPersistedRosterRefresh(registry);
			expect(listings.count()).toBe(1);
		} finally {
			listings.restore();
		}
	}, 30_000);

	it("starts no second background re-scan for a writer change while one is held", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-single-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const first = await unrelatedWriter(tempDir, "First", tree.dir);
		const second = await unrelatedWriter(tempDir, "Second", tree.dir);
		openManagers.push(first, second);
		const listings = countRootListings(tree.rootFile);
		try {
			gated.hold();
			const started = gated.nextLoad();
			first.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			// Once the re-scan has started and waits at the gate, a second writer
			// change and call while it is held start no other re-scan.
			await started;
			second.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			gated.release();
			await waitForPersistedRosterRefresh(registry);
			// The held re-scan, then its one pass for the change it saw.
			expect(listings.count()).toBe(2);
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			await waitForPersistedRosterRefresh(registry);
			expect(listings.count()).toBe(2);
		} finally {
			listings.restore();
		}
	}, 30_000);

	it("re-scans at a later call after a background re-scan failed", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-failed-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const other = await unrelatedWriter(tempDir, "Other", tree.dir);
		openManagers.push(other);
		const listings = countRootListings(tree.rootFile);
		try {
			gated.failNextLoad();
			other.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			await waitForPersistedRosterRefresh(registry);
			// The re-scan failed before it listed anything; the last roster stays.
			expect(listings.count()).toBe(0);
			expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			await waitForPersistedRosterRefresh(registry);
			expect(listings.count()).toBe(1);
		} finally {
			listings.restore();
		}
	}, 30_000);

	it("makes no call wait for a re-scan when a subagent the scan met running here ends", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-live-end-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		// A new subagent starts: its journal is claimed and its ref is live, so
		// the re-scan its claim starts meets it running here.
		const freshFile = await writeTranscript(path.dirname(tree.laneFile), "Fresh", tree.dir);
		const fresh = await SessionManager.open(freshFile, path.dirname(freshFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		fresh.claimForWriting();
		registry.register({
			id: "Fresh",
			displayName: "Fresh",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: makeFakeSession().session,
			sessionFile: freshFile,
		});
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		await waitForPersistedRosterRefresh(registry);
		// It ends: its journal is released and its ref unregistered. The next
		// call answers while the re-scan that follows is held.
		gated.hold();
		await fresh.close();
		expect(registry.unregister("Fresh")).toBe(true);
		const call = ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const answer = await Promise.race([call, Bun.sleep(5_000).then(() => "held")]);
		gated.release();
		await call;
		await waitForPersistedRosterRefresh(registry);
		expect(answer).toBe(tree.rootFile);
		expect(registry.get("Fresh")).toMatchObject({ status: "parked", session: null, sessionFile: freshFile });
	}, 30_000);

	it("makes no call wait for a re-scan when a subagent another thread of this process ran ends", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-thread-end-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		const siblingFile = await writeTranscript(path.dirname(tree.laneFile), "Sibling", tree.dir);
		const sibling = await holdLeaseFromAnotherThread(siblingFile);
		try {
			expect(sessionJournalLiveness(siblingFile)).toBe("elsewhere");
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			expect(registry.get("Sibling")).toBeUndefined();
		} finally {
			// It ends: the other thread gives its lease back.
			sibling.release();
		}
		// The next call answers while the re-scan that follows is held.
		gated.hold();
		const call = ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const answer = await unlessHeld(call);
		gated.release();
		await call;
		await waitForPersistedRosterRefresh(registry);
		expect(answer).toBe(tree.rootFile);
		expect(registry.get("Sibling")).toMatchObject({ status: "parked", session: null, sessionFile: siblingFile });
	}, 30_000);

	it("delivers a message to a subagent another thread ran that just ended, sent while the re-scan its end started is held", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-thread-send-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		const siblingFile = await writeTranscript(path.dirname(tree.laneFile), "Sibling", tree.dir);
		const sibling = await holdLeaseFromAnotherThread(siblingFile);
		try {
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			expect(registry.get("Sibling")).toBeUndefined();
		} finally {
			sibling.release();
		}
		// The send misses Sibling and waits for the re-scan that offers it.
		gated.hold();
		const sending = executeSend(
			{ registry, senderId: "Worker", sessionFileHint: tree.rootFile, storage: gated.storage },
			{ to: "Sibling", message: "resume" },
		);
		const started = gated.nextLoad();
		gated.release();
		await started;
		const result = await sending;
		expect(result.isError).toBeFalsy();
		expect(revived).toEqual(["Sibling"]);
	}, 30_000);

	it("finds a subagent another thread ran that just ended when the re-scan its end started settles during the first look", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-mid-look-");
		const tree = await buildTree(tempDir);
		const siblingFile = await writeTranscript(path.dirname(tree.laneFile), "Sibling", tree.dir);
		const sibling = await holdLeaseFromAnotherThread(siblingFile);
		try {
			await ensurePersistedRoster(registry, tree.rootFile);
			expect(registry.get("Sibling")).toBeUndefined();
		} finally {
			sibling.release();
		}
		// The first look misses Sibling, then yields while the re-scan its end
		// started runs and settles: nothing is left to wait for afterwards.
		const found = await lookOnceMore(
			registry,
			async () => {
				await ensurePersistedRoster(registry, tree.rootFile);
				const seen = registry.get("Sibling");
				await waitForPersistedRosterRefresh(registry);
				return seen;
			},
			{ sessionFile: tree.rootFile },
		);
		expect(found?.sessionFile).toBe(siblingFile);
	}, 30_000);

	it("answers a call that waited for a stale roster once a re-scan that began after the call settles, though it is stale again", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-stale-bound-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		expect(registry.get("Parked")).toMatchObject({ status: "parked", session: null });
		// Each scan's restored `Parked` goes away right after the scan registers
		// it, so every scan settles on a stale roster.
		const realRegisterIfAvailable = registry.registerIfAvailable.bind(registry);
		const churn = spyOn(registry, "registerIfAvailable").mockImplementation((input, expected) => {
			const ref = realRegisterIfAvailable(input, expected);
			if (ref && input.id === "Parked") queueMicrotask(() => registry.unregister("Parked", ref));
			return ref;
		});
		const listings = countRootListings(tree.rootFile);
		try {
			expect(registry.unregister("Parked")).toBe(true);
			gated.hold();
			const started = gated.nextLoad();
			const first = ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			await started;
			// Two calls come while that re-scan runs: its body started before
			// they came, so they wait for one more, whose body starts after them.
			const second = ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			const third = ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			gated.release();
			const answers = await unlessHeld(Promise.all([first, second, third]));
			expect(answers).toEqual([tree.rootFile, tree.rootFile, tree.rootFile]);
			expect(listings.count()).toBe(2);
		} finally {
			gated.release();
			churn.mockRestore();
			listings.restore();
		}
	}, 30_000);

	it("answers a stale call once the re-scan it waited for ends, though other roots' calls evicted the latch meanwhile", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-stale-evicted-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		// 31 other roots fill the latch cache (32 latches) behind this root's,
		// which stays the oldest.
		const others = await Promise.all(
			Array.from({ length: 32 }, (_, i) => writeTranscript(tempDir.join(`other-${i}`), "root", tree.dir)),
		);
		for (const other of others.slice(0, 31)) await ensurePersistedRoster(registry, other);
		// A storage whose root probe answers at once: a call through it evicts
		// within one drain of the microtask queue.
		const probesAtOnce: SessionStorage = new FileSessionStorage();
		probesAtOnce.exists = async () => false;
		const writer = await unrelatedWriter(tempDir, "Writer", tree.dir);
		const listings = countRootListings(tree.rootFile);
		try {
			gated.hold();
			const started = gated.nextLoad();
			// A writer change makes the roster old: this call starts a held re-scan.
			writer.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			// A restored ref going away makes it stale: this call joins that re-scan.
			expect(registry.unregister("Parked")).toBe(true);
			const stale = ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			await started;
			// A 33rd root evicts this root's latch, the oldest settled one, while
			// the re-scan runs, so the latch the re-scan fills is dropped.
			const evicting = ensurePersistedRoster(registry, others[31], probesAtOnce);
			const drained = Promise.withResolvers<void>();
			setImmediate(drained.resolve);
			await drained.promise;
			gated.release();
			expect(await unlessHeld(stale)).toBe(tree.rootFile);
			await evicting;
			expect(listings.count()).toBe(1);
		} finally {
			gated.release();
			listings.restore();
			await writer.close();
		}
	}, 30_000);

	it("answers a call with the scan that started after it, though a later call replaced that scan's stale latch", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-stale-replaced-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.unregister("Parked")).toBe(true);
		const first = gatedStorage();
		const replacement = gatedStorage();
		replacement.storage.exists = async () => false;
		// The early call comes before the scan starts, and reaches the latch
		// only after a later call has.
		const earlyStorage: SessionStorage = new FileSessionStorage();
		const earlyProbe = Promise.withResolvers<boolean>();
		earlyStorage.exists = () => earlyProbe.promise;
		const early = ensurePersistedRoster(registry, tree.rootFile, earlyStorage);
		// The first scan's restored `Parked` goes away, so it settles stale.
		const realRegisterIfAvailable = registry.registerIfAvailable.bind(registry);
		let removed = false;
		const churn = spyOn(registry, "registerIfAvailable").mockImplementation((input, expected) => {
			const ref = realRegisterIfAvailable(input, expected);
			if (!removed && ref && input.id === "Parked") {
				removed = true;
				queueMicrotask(() => registry.unregister("Parked", ref));
			}
			return ref;
		});
		first.hold();
		replacement.hold();
		const firstStarted = first.nextLoad();
		const replacementStarted = replacement.nextLoad().then(() => "started" as const);
		const drain = async (): Promise<void> => {
			const drained = Promise.withResolvers<void>();
			setImmediate(drained.resolve);
			await drained.promise;
		};
		try {
			const leading = ensurePersistedRoster(registry, tree.rootFile, first.storage);
			await firstStarted;
			const late = ensurePersistedRoster(registry, tree.rootFile, replacement.storage);
			await drain();
			earlyProbe.resolve(false);
			await drain();
			first.release();
			// The late call replaces the stale latch with its own held scan.
			expect(await unlessHeld(replacementStarted)).toBe("started");
			expect(removed).toBe(true);
			const answer = await unlessHeld(early, 1_000);
			replacement.release();
			await Promise.all([leading, late, early]);
			expect(answer).toBe(tree.rootFile);
		} finally {
			earlyProbe.resolve(false);
			first.release();
			replacement.release();
			churn.mockRestore();
		}
	}, 30_000);

	it("says an agent is unknown, not still restoring, when only another root's roster refused that name", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-restore-other-root-");
		const dir = tempDir.path();
		const rootA = await writeTranscript(path.join(dir, "a"), "root", dir);
		const siblingFile = await writeTranscript(path.join(dir, "a", "root"), "Sibling", dir);
		const rootB = await writeTranscript(path.join(dir, "b"), "root", dir);
		const sibling = await holdLeaseFromAnotherThread(siblingFile);
		try {
			await ensurePersistedRoster(registry, rootA);
		} finally {
			sibling.release();
		}
		await ensurePersistedRoster(registry, rootB);
		const result = await executeSend(
			{ registry, senderId: "Worker", sessionFileHint: rootB },
			{ to: "Sibling", message: "resume" },
		);
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Unknown agent") });
		expect(revived).toEqual([]);
	}, 30_000);

	it("says a name is still restoring only while its freed transcript is there, a re-scan is pending and nothing holds the name", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-restore-candidate-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		const siblingFile = await writeTranscript(path.dirname(tree.laneFile), "Sibling", tree.dir);
		const sibling = await holdLeaseFromAnotherThread(siblingFile);
		try {
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		} finally {
			sibling.release();
		}
		expect(rosterRestorePending(registry, tree.rootFile, "Sibling")).toBe(false);
		gated.hold();
		try {
			// The next call starts the re-scan, held before it offers Sibling.
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			expect(rosterRestorePending(registry, tree.rootFile, "Sibling")).toBe(true);
			registry.register({
				id: "Sibling",
				displayName: "Sibling",
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: makeFakeSession().session,
				sessionFile: siblingFile,
			});
			expect(rosterRestorePending(registry, tree.rootFile, "Sibling")).toBe(false);
			expect(registry.unregister("Sibling")).toBe(true);
			fs.rmSync(siblingFile);
			expect(rosterRestorePending(registry, tree.rootFile, "Sibling")).toBe(false);
		} finally {
			gated.release();
			await waitForPersistedRosterRefresh(registry);
		}
	}, 30_000);

	it("tells the sender to send again when the re-scan that restores an agent another thread ran outlasts the lookup bound, then delivers", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-thread-slow-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		const siblingFile = await writeTranscript(path.dirname(tree.laneFile), "Sibling", tree.dir);
		const sibling = await holdLeaseFromAnotherThread(siblingFile);
		try {
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		} finally {
			sibling.release();
		}
		// The bound is spent at once, and the re-scan that offers Sibling is held.
		setRosterLookupWaitForTests(0);
		gated.hold();
		try {
			const first = await unlessHeld(
				executeSend(
					{ registry, senderId: "Worker", sessionFileHint: tree.rootFile, storage: gated.storage },
					{ to: "Sibling", message: "resume" },
				),
			);
			if (first === "held") throw new Error("The send waited past its bound for the held re-scan");
			expect(first.isError).toBe(true);
			expect(first.content[0]).toMatchObject({ text: expect.stringContaining("send again") });
			expect(revived).toEqual([]);
			gated.release();
			await waitForPersistedRosterRefresh(registry);
			const second = await executeSend(
				{ registry, senderId: "Worker", sessionFileHint: tree.rootFile, storage: gated.storage },
				{ to: "Sibling", message: "resume" },
			);
			expect(second.isError).toBeFalsy();
			expect(revived).toEqual(["Sibling"]);
		} finally {
			setRosterLookupWaitForTests(undefined);
			gated.release();
			await waitForPersistedRosterRefresh(registry);
		}
	}, 30_000);

	it("scans again for a stale call whose background re-scan failed", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-failed-join-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const writer = await unrelatedWriter(tempDir, "Writer", tree.dir);
		const listings = countRootListings(tree.rootFile);
		try {
			// A writer change starts a held re-scan, which fails when it loads.
			writer.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			gated.failNextLoad();
			// A restored ref going away makes the roster stale: the call joins
			// the failing re-scan, then scans for itself.
			expect(registry.unregister("Parked")).toBe(true);
			expect(await unlessHeld(ensurePersistedRoster(registry, tree.rootFile, gated.storage))).toBe(tree.rootFile);
			expect(listings.count()).toBe(1);
			expect(registry.get("Parked")).toMatchObject({ status: "parked", session: null });
		} finally {
			listings.restore();
			await writer.close();
		}
	}, 30_000);

	it("looks once more only for a scan that ended in the registry it searches", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-lookup-other-registry-");
		const tree = await buildTree(tempDir);
		const otherRoot = await writeTranscript(tempDir.join("other"), "root", tree.dir);
		await ensurePersistedRoster(registry, tree.rootFile);
		let looks = 0;
		const found = await lookOnceMore(
			registry,
			async () => {
				looks++;
				// Another registry's scan ends while this look runs.
				if (looks === 1) await ensurePersistedRoster(new AgentRegistry(), otherRoot);
				return registry.get("Nobody");
			},
			{ sessionFile: tree.rootFile },
		);
		expect(found).toBeUndefined();
		expect(looks).toBe(1);
	}, 30_000);

	it("delivers a message to a revived worker that just ended, sent while the re-scan its end started runs", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-revived-end-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
		// Lane is revived: its journal is claimed and a session attaches under
		// its own id, and the re-scan that follows meets it running here.
		const manager = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		expect(registry.attachSession("Lane", makeFakeSession().session, tree.laneFile)).toBe(true);
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		await waitForPersistedRosterRefresh(registry);
		// It ends, and a message comes for it while the re-scan its end starts
		// is held: the send waits for that re-scan and finds the worker parked.
		gated.hold();
		await manager.close();
		expect(registry.unregister("Lane")).toBe(true);
		const sending = executeSend(
			{ registry, senderId: "Worker", sessionFileHint: tree.rootFile, storage: gated.storage },
			{ to: "Lane", message: "ping" },
		);
		await Bun.sleep(20);
		gated.release();
		const result = await sending;
		expect(result.isError).toBeFalsy();
		expect(revived).toEqual(["Lane"]);
	}, 30_000);

	/**
	 * Revive `Lane` in `tree` (claim its journal, attach a session under its
	 * own id), let the re-scan that follows meet it running here, then end it:
	 * close its journal and unregister it.
	 */
	async function reviveThenEndLane(tree: Tree): Promise<void> {
		await ensurePersistedRoster(registry, tree.rootFile);
		const manager = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		expect(registry.attachSession("Lane", makeFakeSession().session, tree.laneFile)).toBe(true);
		await ensurePersistedRoster(registry, tree.rootFile);
		await waitForPersistedRosterRefresh(registry);
		await manager.close();
		expect(registry.unregister("Lane")).toBe(true);
	}

	/** Lane after a roster call, then after the re-scans it started ended and one more call. */
	async function laneAfterTwoCalls(tree: Tree): Promise<[AgentRef | undefined, AgentRef | undefined]> {
		await ensurePersistedRoster(registry, tree.rootFile);
		const first = registry.get("Lane");
		await waitForPersistedRosterRefresh(registry);
		await ensurePersistedRoster(registry, tree.rootFile);
		return [first, registry.get("Lane")];
	}

	it("offers no parked ref for a transcript another process took after its run here ended", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-ended-other-process-");
		const tree = await buildTree(tempDir);
		await reviveThenEndLane(tree);
		const holder = await HoldingProcess.run(tempDir, tree.laneFile);
		try {
			expect(await laneAfterTwoCalls(tree)).toEqual([undefined, undefined]);
		} finally {
			await holder.close();
		}
	}, 30_000);

	it("offers no parked ref for a transcript whose copy this process writes after its run here ended", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-ended-copy-");
		const tree = await buildTree(tempDir);
		await reviveThenEndLane(tree);
		const copyFile = tempDir.join("copy.jsonl");
		fs.copyFileSync(tree.laneFile, copyFile);
		const copy = await SessionManager.open(copyFile, path.dirname(copyFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(copy);
		copy.claimForWriting();
		expect(sessionJournalLiveness(tree.laneFile)).toBe("copy");
		expect(await laneAfterTwoCalls(tree)).toEqual([undefined, undefined]);
	}, 30_000);

	it("offers no parked ref for a transcript this process claims again, unattached, after its run here ended", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-ended-reclaimed-");
		const tree = await buildTree(tempDir);
		await reviveThenEndLane(tree);
		const again = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(again);
		again.claimForWriting();
		expect(await laneAfterTwoCalls(tree)).toEqual([undefined, undefined]);
	}, 30_000);

	it("offers no parked ref for a transcript deleted after its run here ended", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-ended-deleted-");
		const tree = await buildTree(tempDir);
		await reviveThenEndLane(tree);
		fs.rmSync(tree.laneFile);
		expect(await laneAfterTwoCalls(tree)).toEqual([undefined, undefined]);
	}, 30_000);

	it("keeps a transcript whose run ended during a re-scan in the roster that re-scan settles", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-ended-mid-rescan-");
		const dir = tempDir.path();
		// Two roots that share only the name `Lane`.
		const rootA = await writeTranscript(path.join(dir, "a"), "root", dir);
		const laneA = await writeTranscript(path.join(dir, "a", "root"), "Lane", dir);
		const rootB = await writeTranscript(path.join(dir, "b"), "root", dir);
		const laneB = await writeTranscript(path.join(dir, "b", "root"), "Lane", dir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, rootA, gated.storage);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", sessionFile: laneA });
		// Lane is revived, and the re-scan its claim starts meets it running.
		const manager = await SessionManager.open(laneA, path.dirname(laneA), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		expect(registry.attachSession("Lane", makeFakeSession().session, laneA)).toBe(true);
		await ensurePersistedRoster(registry, rootA, gated.storage);
		await waitForPersistedRosterRefresh(registry);
		// Its writer stops: the re-scan the next call starts is held before it
		// lists anything, and the run ends while it is held.
		gated.hold();
		await manager.close();
		await ensurePersistedRoster(registry, rootA, gated.storage);
		expect(registry.unregister("Lane")).toBe(true);
		// The re-scan then reaches Lane's transcript and waits at its tombstone
		// probe; a roster call comes meanwhile.
		const probed = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const tombstone = getAgentTombstonePath(laneA);
		const realAccess = fs.promises.access;
		const access = spyOn(fs.promises, "access").mockImplementation((async (
			target: fs.PathLike,
			...rest: unknown[]
		) => {
			if (String(target) === tombstone) {
				probed.resolve();
				await held.promise;
			}
			return Reflect.apply(realAccess, fs.promises, [target, ...rest]);
		}) as typeof fs.promises.access);
		try {
			gated.release();
			await probed.promise;
			await ensurePersistedRoster(registry, rootA, gated.storage);
			held.resolve();
			await waitForPersistedRosterRefresh(registry);
		} finally {
			held.resolve();
			access.mockRestore();
		}
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null, sessionFile: laneA });
		// Root B's scan takes the name; root A's next call gives it back.
		await ensurePersistedRoster(registry, rootB);
		await waitForPersistedRosterRefresh(registry);
		expect(registry.get("Lane")?.sessionFile).toBe(laneB);
		await ensurePersistedRoster(registry, rootA, gated.storage);
		expect(registry.get("Lane")?.sessionFile).toBe(laneA);
	}, 30_000);

	it("gives a name whose run here ended back to this root's transcript at once, not another root's", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-alias-end-two-roots-");
		const dir = tempDir.path();
		// Two roots that share only the name `Lane`.
		const rootA = await writeTranscript(path.join(dir, "a"), "root", dir);
		const laneA = await writeTranscript(path.join(dir, "a", "root"), "Lane", dir);
		const rootB = await writeTranscript(path.join(dir, "b"), "root", dir);
		const laneB = await writeTranscript(path.join(dir, "b", "root"), "Lane", dir);
		// A pane resumed on root A's Lane transcript runs it as Main.
		const manager = await SessionManager.open(laneA, path.dirname(laneA), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "Main",
			kind: "main",
			session: makeFakeSession().session,
			sessionFile: laneA,
		});
		await ensurePersistedRoster(registry, rootA);
		await waitForPersistedRosterRefresh(registry);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		// The pane ends, and root B's scan puts its own Lane under the name.
		await manager.close();
		expect(registry.unregister(MAIN_AGENT_ID)).toBe(true);
		await ensurePersistedRoster(registry, rootB);
		await waitForPersistedRosterRefresh(registry);
		expect(registry.get("Lane")?.sessionFile).toBe(laneB);
		// Back on root A, the name means root A's transcript in that call.
		await ensurePersistedRoster(registry, rootA);
		expect(registry.get("Lane")?.sessionFile).toBe(laneA);
		await waitForPersistedRosterRefresh(registry);
	}, 30_000);

	/**
	 * Run `id` here (claim its journal, attach a session under its own id),
	 * let the re-scan that follows meet it running, then end it: close its
	 * journal and unregister it.
	 */
	async function runThenEnd(rootFile: string, id: string, file: string, storage: SessionStorage): Promise<void> {
		await ensurePersistedRoster(registry, rootFile, storage);
		const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		expect(registry.attachSession(id, makeFakeSession().session, file)).toBe(true);
		await ensurePersistedRoster(registry, rootFile, storage);
		await waitForPersistedRosterRefresh(registry);
		await manager.close();
		expect(registry.unregister(id)).toBe(true);
	}

	/** A root whose subagent `Lead` has a child `Lead.Helper`, whose published output sits beside its transcript. */
	async function buildNestedTree(tempDir: TempDir) {
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		const leadFile = await writeTranscript(path.join(dir, "root"), "Lead", dir);
		const leadDir = path.join(dir, "root", "Lead");
		const helperFile = await writeTranscript(leadDir, "Lead.Helper", dir);
		const helperOutput = path.join(leadDir, "Lead.Helper.md");
		fs.writeFileSync(helperOutput, "helper output\n");
		fs.writeFileSync(path.join(leadDir, "Lead.Helper.json"), JSON.stringify({ count: 3 }));
		return { dir, rootFile, leadFile, leadDir, helperFile, helperOutput };
	}

	it("reads a nested agent's published output at once while the re-scan its parent's end started is held", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-nested-");
		resetRegisteredArtifactDirsForTests();
		const tree = await buildNestedTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		expect(registry.get("Lead.Helper")).toMatchObject({ status: "parked", sessionFile: tree.helperFile });
		// Lead runs here and ends: its dir is listed only through its ref,
		// which the held re-scan has not restored.
		await runThenEnd(tree.rootFile, "Lead", tree.leadFile, gated.storage);
		gated.hold();
		const context = { sessionFile: tree.rootFile, storage: gated.storage };
		const router = InternalUrlRouter.instance();
		try {
			const located = await unlessHeld(router.locate("agent://Lead.Helper", context));
			const resolved = await unlessHeld(router.resolve("agent://Lead.Helper", context));
			const field = await unlessHeld(router.resolve("agent://Lead.Helper/count", context));
			expect(registry.get("Lead")).toBeUndefined();
			expect(located).toBe(tree.helperOutput);
			expect(resolved === "held" ? resolved : resolved.content).toContain("helper output");
			expect(field === "held" ? field : JSON.parse(field.content)).toBe(3);
		} finally {
			gated.release();
			await waitForPersistedRosterRefresh(registry);
		}
	}, 30_000);

	it("reads a deeper nested agent's published output at once while the re-scan its parent's end started is held", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-deeper-");
		resetRegisteredArtifactDirsForTests();
		const tree = await buildNestedTree(tempDir);
		const helperDir = path.join(tree.leadDir, "Lead.Helper");
		await writeTranscript(helperDir, "Lead.Helper.Sub", tree.dir);
		const subOutput = path.join(helperDir, "Lead.Helper.Sub.md");
		fs.writeFileSync(subOutput, "sub output\n");
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		expect(registry.get("Lead.Helper.Sub")).toMatchObject({ status: "parked" });
		// Lead runs here; its child Lead.Helper runs and ends.
		const lead = await SessionManager.open(tree.leadFile, tree.leadDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(lead);
		lead.claimForWriting();
		expect(registry.attachSession("Lead", makeFakeSession().session, tree.leadFile)).toBe(true);
		await runThenEnd(tree.rootFile, "Lead.Helper", tree.helperFile, gated.storage);
		gated.hold();
		const context = { sessionFile: tree.rootFile, storage: gated.storage };
		try {
			const located = await unlessHeld(InternalUrlRouter.instance().locate("agent://Lead.Helper.Sub", context));
			expect(registry.get("Lead.Helper")).toBeUndefined();
			expect(located).toBe(subOutput);
		} finally {
			gated.release();
			await waitForPersistedRosterRefresh(registry);
		}
	}, 30_000);

	it("waits once for a fresh nested agent that just ended, then reads its output", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-fresh-");
		resetRegisteredArtifactDirsForTests();
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		fs.mkdirSync(path.join(dir, "root"), { recursive: true });
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, rootFile, gated.storage);
		// Lead and its child start new here and end back to back.
		const leadFile = await writeTranscript(path.join(dir, "root"), "Lead", dir);
		const leadDir = path.join(dir, "root", "Lead");
		const helperFile = await writeTranscript(leadDir, "Lead.Helper", dir);
		const helperOutput = path.join(leadDir, "Lead.Helper.md");
		fs.writeFileSync(helperOutput, "helper output\n");
		const managers: SessionManager[] = [];
		for (const [id, file, parentId] of [
			["Lead", leadFile, MAIN_AGENT_ID],
			["Lead.Helper", helperFile, "Lead"],
		] as const) {
			const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			manager.claimForWriting();
			managers.push(manager);
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId,
				session: makeFakeSession().session,
				sessionFile: file,
			});
		}
		await ensurePersistedRoster(registry, rootFile, gated.storage);
		await waitForPersistedRosterRefresh(registry);
		for (const manager of managers) await manager.close();
		expect(registry.unregister("Lead.Helper")).toBe(true);
		expect(registry.unregister("Lead")).toBe(true);
		// No ref proves Lead.Helper's dir was searched: the read waits for the
		// held re-scan, then finds the output.
		gated.hold();
		const started = gated.nextLoad();
		const reading = InternalUrlRouter.instance().locate("agent://Lead.Helper", {
			sessionFile: rootFile,
			storage: gated.storage,
		});
		try {
			await started;
			expect(await unlessHeld(reading, 100)).toBe("held");
		} finally {
			gated.release();
		}
		expect(await reading).toBe(helperOutput);
	}, 30_000);

	it("answers a registered agent with no output from its progress at once while a re-scan is held", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-progress-");
		resetRegisteredArtifactDirsForTests();
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const other = await unrelatedWriter(tempDir, "Other", tree.dir);
		openManagers.push(other);
		gated.hold();
		other.claimForWriting();
		// The re-scan this call starts is held; the read below goes through a
		// storage that holds nothing, so only a wait for that re-scan holds it.
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const context = { sessionFile: tree.rootFile, storage: new FileSessionStorage() };
		try {
			// Lane is parked with no published output: its own dir was searched.
			const resolved = await unlessHeld(InternalUrlRouter.instance().resolve("agent://Lane", context));
			expect(resolved).not.toBe("held");
			expect(resolved === "held" ? resolved : resolved.notes?.[0]).toBe(
				"No published output; progress from session file (read-only) (parked)",
			);
		} finally {
			gated.release();
			await waitForPersistedRosterRefresh(registry);
		}
	}, 30_000);

	it("serves history://Worker from Worker's transcript, not worker's, while the re-scan Worker's end started is held", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-history-case-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		const lowerFile = await writeTranscript(path.join(dir, "root"), "worker", dir);
		const workerFile = await writeTranscript(path.join(dir, "root"), "Worker", dir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, rootFile, gated.storage);
		expect(registry.get("worker")?.sessionFile).toBe(lowerFile);
		await runThenEnd(rootFile, "Worker", workerFile, gated.storage);
		gated.hold();
		const started = gated.nextLoad();
		const locating = InternalUrlRouter.instance().locate("history://Worker", {
			sessionFile: rootFile,
			storage: gated.storage,
		});
		try {
			await started;
			await Bun.sleep(20);
		} finally {
			gated.release();
		}
		expect(await locating).toBe(workerFile);
	}, 30_000);

	it("answers a miss at once when the settled roster already covers the lookup, while another root's re-scan is held", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-covered-");
		const dir = tempDir.path();
		// Two roots with no name in common, so neither's scan touches the
		// other's refs.
		const rootA = await writeTranscript(path.join(dir, "a"), "root", dir);
		await writeTranscript(path.join(dir, "a", "root"), "Ann", dir);
		const rootB = await writeTranscript(path.join(dir, "b"), "root", dir);
		await writeTranscript(path.join(dir, "b", "root"), "Bea", dir);
		const storageA = new FileSessionStorage();
		const gatedB = gatedStorage();
		await ensurePersistedRoster(registry, rootA, storageA);
		await ensurePersistedRoster(registry, rootB, gatedB.storage);
		const other = await unrelatedWriter(tempDir, "Other", dir);
		openManagers.push(other);
		other.claimForWriting();
		// Root A's roster settles on a scan after that writer change; root B's
		// re-scan for it is then held.
		await ensurePersistedRoster(registry, rootA, storageA);
		await waitForPersistedRosterRefresh(registry);
		gatedB.hold();
		await ensurePersistedRoster(registry, rootB, gatedB.storage);
		try {
			const result = await unlessHeld(
				executeSend(
					{ registry, senderId: "Worker", sessionFileHint: rootA, storage: storageA },
					{ to: "Ghost", message: "ping" },
				),
			);
			expect(result).not.toBe("held");
			expect(result === "held" ? result : result.isError).toBe(true);
		} finally {
			gatedB.release();
			await waitForPersistedRosterRefresh(registry);
		}
	}, 30_000);

	it("answers a miss after its wait bound when the re-scan it waits for never settles", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-never-settles-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const other = await unrelatedWriter(tempDir, "Other", tree.dir);
		openManagers.push(other);
		setRosterLookupWaitForTests(300);
		gated.hold();
		other.claimForWriting();
		try {
			// The re-scan the send's roster call starts is held for as long as
			// the send runs: a filesystem that never answers.
			const result = await unlessHeld(
				executeSend(
					{ registry, senderId: "Worker", sessionFileHint: tree.rootFile, storage: gated.storage },
					{ to: "Ghost", message: "ping" },
				),
			);
			expect(result).not.toBe("held");
			expect(result === "held" ? result : result.isError).toBe(true);
		} finally {
			setRosterLookupWaitForTests(undefined);
			gated.release();
			await waitForPersistedRosterRefresh(registry);
		}
	}, 30_000);

	it("delivers to an agent that ended after the running re-scan's second pass met it running", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-second-pass-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		const w7File = await writeTranscript(path.join(dir, "root"), "W7", dir);
		// `Zed` sorts after W7, and its child dir is loaded after W7 is checked.
		await writeTranscript(path.join(dir, "root"), "Zed", dir);
		const zedDir = path.join(dir, "root", "Zed");
		await writeTranscript(zedDir, "Zed.Child", dir);
		const forced = await unrelatedWriter(tempDir, "Forced", dir);
		const started = await unrelatedWriter(tempDir, "Started", dir);
		openManagers.push(forced, started);
		const storage: SessionStorage = new FileSessionStorage();
		let armed = false;
		let zedLoads = 0;
		const reached = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		storage.load = async scope => {
			if (!armed || !scope?.dirs?.includes(zedDir)) return;
			zedLoads++;
			// A writer change during the first pass: the re-scan scans once more.
			if (zedLoads === 1) forced.claimForWriting();
			// The second pass has checked W7, and met it running.
			if (zedLoads === 2) {
				reached.resolve();
				await held.promise;
			}
		};
		await ensurePersistedRoster(registry, rootFile, storage);
		// W7 is revived, and a re-scan meets it running.
		const w7 = await SessionManager.open(w7File, path.dirname(w7File), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		w7.claimForWriting();
		expect(registry.attachSession("W7", makeFakeSession().session, w7File)).toBe(true);
		await ensurePersistedRoster(registry, rootFile, storage);
		await waitForPersistedRosterRefresh(registry);
		// A writer change starts the re-scan whose second pass is held.
		armed = true;
		started.claimForWriting();
		await ensurePersistedRoster(registry, rootFile, storage);
		await reached.promise;
		// W7 ends, and a peer sends to it at once. The send checks the recipient,
		// the roster call checks W7's entry, then the send looks it up: on that
		// third lookup it has missed and waits.
		await w7.close();
		expect(registry.unregister("W7")).toBe(true);
		const get = registry.get.bind(registry);
		const missed = Promise.withResolvers<void>();
		let lookups = 0;
		const lookup = spyOn(registry, "get").mockImplementation(id => {
			if (id === "W7" && ++lookups === 3) missed.resolve();
			return get(id);
		});
		try {
			const sending = executeSend(
				{ registry, senderId: "Worker", sessionFileHint: rootFile, storage },
				{ to: "W7", message: "ping" },
			);
			await missed.promise;
			await Bun.sleep(0);
			held.resolve();
			const result = await unlessHeld(sending);
			expect(result === "held" ? result : result.isError).toBeFalsy();
			expect(revived).toEqual(["W7"]);
		} finally {
			lookup.mockRestore();
			held.resolve();
			await waitForPersistedRosterRefresh(registry);
		}
	}, 30_000);

	it("answers an absent id as absent at once, and after a re-scan that failed", async () => {
		using tempDir = TempDir.createSync("@omp-roster-miss-absent-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const context = { sessionFile: tree.rootFile, storage: gated.storage };
		const send = () =>
			executeSend(
				{ registry, senderId: "Worker", sessionFileHint: tree.rootFile, storage: gated.storage },
				{ to: "Ghost", message: "ping" },
			);
		// No re-scan runs: the miss stands at once.
		const first = await unlessHeld(send());
		expect(first === "held" ? first : first.isError).toBe(true);
		await expect(InternalUrlRouter.instance().resolve("history://Ghost", context)).rejects.toThrow(
			"Unknown agent: Ghost",
		);
		// A writer change starts a re-scan that fails; the send waits for it and
		// answers absent.
		const other = await unrelatedWriter(tempDir, "Other", tree.dir);
		openManagers.push(other);
		gated.failNextLoad();
		other.claimForWriting();
		const second = await unlessHeld(send());
		expect(second === "held" ? second : second.isError).toBe(true);
		await waitForPersistedRosterRefresh(registry);
	}, 30_000);

	it("starts no re-scan within 100 ms of the last roster call, and scans once for the changes of a burst", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-burst-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		const first = await unrelatedWriter(tempDir, "First", tree.dir);
		const second = await unrelatedWriter(tempDir, "Second", tree.dir);
		openManagers.push(first, second);
		const listings = countRootListings(tree.rootFile);
		let started = false;
		void gated.nextLoad().then(() => {
			started = true;
		});
		try {
			// Two subagent starts in a burst, each followed by a roster call.
			first.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			// This timer is due before the hold's, so it runs first even when the
			// loop stalls: no re-scan has started yet.
			await Bun.sleep(50);
			expect(started).toBe(false);
			second.claimForWriting();
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			// The re-scan starts once the calls pause, and sees both changes.
			await waitForPersistedRosterRefresh(registry);
			expect(listings.count()).toBe(1);
		} finally {
			listings.restore();
		}
	}, 30_000);

	it("starts a writer change's re-scan within its hold bound while roster calls keep coming", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-stream-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		const other = await unrelatedWriter(tempDir, "Other", tree.dir);
		openManagers.push(other);
		const listings = countRootListings(tree.rootFile);
		try {
			other.claimForWriting();
			const changed = performance.now();
			// A call every few milliseconds: never a pause long enough to start
			// the re-scan, so only the hold's bound (1 s) can.
			while (performance.now() - changed < 3_000 && listings.count() === 0) {
				await ensurePersistedRoster(registry, tree.rootFile);
				await Bun.sleep(5);
			}
			const startedAfter = performance.now() - changed;
			expect(listings.count()).toBeGreaterThan(0);
			expect(startedAfter).toBeLessThan(2_000);
			await waitForPersistedRosterRefresh(registry);
		} finally {
			listings.restore();
		}
	}, 30_000);

	it("starts a held re-scan at once for a lookup that misses, so the lookup waits one re-scan", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-refresh-miss-");
		const tree = await buildTree(tempDir);
		const gated = gatedStorage();
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		// Lane is revived, and the re-scan that follows meets it running here.
		const manager = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		expect(registry.attachSession("Lane", makeFakeSession().session, tree.laneFile)).toBe(true);
		await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
		await waitForPersistedRosterRefresh(registry);
		// A steady stream of roster calls would hold the next re-scan until its
		// 1 s bound.
		let streaming = true;
		const stream = (async () => {
			while (streaming) {
				await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
				await Bun.sleep(5);
			}
		})();
		try {
			// Lane ends; the re-scan its end starts is held.
			gated.hold();
			await manager.close();
			expect(registry.unregister("Lane")).toBe(true);
			await ensurePersistedRoster(registry, tree.rootFile, gated.storage);
			// A message for it misses, and the re-scan starts at once.
			const loaded = gated.nextLoad();
			const sent = performance.now();
			const sending = executeSend(
				{ registry, senderId: "Worker", sessionFileHint: tree.rootFile, storage: gated.storage },
				{ to: "Lane", message: "ping" },
			);
			await loaded;
			const startedAfter = performance.now() - sent;
			gated.release();
			const result = await sending;
			expect(startedAfter).toBeLessThan(500);
			expect(result.isError).toBeFalsy();
			expect(revived).toEqual(["Lane"]);
		} finally {
			streaming = false;
			gated.release();
			await stream;
		}
	}, 30_000);

	it("gives a held ref's name to a session that claims its journal during a roster rescan, in that roster call", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-latch-claim-mid-scan-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
		const manager = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		// Releasing the sibling makes the next roster call rescan. During that
		// rescan a session here claims `Lane`'s journal in the microtask after
		// the scan first reads it, so the scan decides on a free journal and
		// latches the parked ref. The same roster call must still give the
		// name to the session, as the release before this change did, and the
		// call after it must keep it.
		expect(registry.unregister("Parked")).toBe(true);
		let armed = true;
		let claiming = false;
		const realOpenSync = fs.openSync;
		const open = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (armed && !claiming && String(target) === tree.laneFile) {
				armed = false;
				queueMicrotask(() => {
					claiming = true;
					try {
						manager.claimForWriting();
					} finally {
						claiming = false;
					}
					registry.register({
						id: MAIN_AGENT_ID,
						displayName: "Main",
						kind: "main",
						session: makeFakeSession().session,
						sessionFile: tree.laneFile,
					});
				});
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		try {
			await ensurePersistedRoster(registry, tree.rootFile);
		} finally {
			open.mockRestore();
		}
		expect(armed).toBe(false);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")?.id).toBe(MAIN_AGENT_ID);
		expect(revived).toEqual([]);
	}, 30_000);

	it("latches a parked ref it holds only on the liveness answer it has just read", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-latch-answer-");
		const tree = await buildTree(tempDir);
		await ensurePersistedRoster(registry, tree.rootFile);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null });
		// The scan reads `Lane`'s journal twice: on entry, and again just before
		// it latches the ref it holds. A session that claims the journal in the
		// microtask after that second read must find the decision already made
		// on a free journal, never a decision made after the claim on the old
		// answer.
		const latches = await latchesOfLane(tree, 2);
		expect(latches).toEqual([true]);
		expect(revived).toEqual([]);
	});

	it("registers a parked transcript only on the liveness answer it has just read", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-register-answer-");
		const tree = await buildTree(tempDir);
		// No scan has registered `Lane`: this scan reads its metadata, then asks
		// once more who holds the journal and registers a parked ref. Nothing
		// may run between that answer and the registration.
		const latches = await latchesOfLane(tree);
		expect(latches).toEqual([true]);
		expect(registry.get("Lane")).toMatchObject({ status: "parked", sessionFile: tree.laneFile });
	});

	it("registers a stored transcript only on the answer it has just read of the file at its path", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-row-register-answer-");
		const tree = await buildTree(tempDir);
		await using store = await storeTreeInSql(tree);
		await runLaneHere(tree.parkedFile);
		expect(await latchesOfLane(tree, undefined, store.storage)).toEqual([true]);
	});

	it("follows the journal a running session is moved to", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-move-");
		const tree = await buildTree(tempDir);
		const session = await createSessionOn(tree.laneFile, tempDir.path());
		const moved = tempDir.join("moved");
		fs.mkdirSync(moved, { recursive: true });

		// `/move` relocates the journal of a session that keeps running.
		await session.sessionManager.moveTo(moved, moved);

		const movedFile = session.sessionManager.getSessionFile();
		expect(movedFile).toBeString();
		expect(path.dirname(movedFile ?? "")).toBe(path.resolve(moved));
		expect(registry.get(MAIN_AGENT_ID)?.sessionFile).toBe(movedFile);
	});

	it("follows the journal a running session branches onto", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-branch-");
		const tree = await buildTree(tempDir);
		const session = await createSessionOn(tree.laneFile, tempDir.path());
		const leafId = session.sessionManager.getLeafId();
		expect(leafId).toBeString();

		// A checkpoint fork and `/btw` both branch the running session onto a
		// new journal without ever passing through a resume.
		expect(await session.fork(leafId ?? undefined)).toBe(true);

		const branchedFile = session.sessionManager.getSessionFile();
		expect(branchedFile).not.toBe(tree.laneFile);
		expect(registry.get(MAIN_AGENT_ID)?.sessionFile).toBe(branchedFile);
	});

	it("gives the journal back when a startup fails before its agent loop exists", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-startup-failure-");
		const tree = await buildTree(tempDir);
		// A running agent already holds the id this startup asks for, which is
		// the collision `createAgentSession` throws on — after it claimed the
		// journal its loop was going to write.
		registry.register({
			id: "Lane",
			displayName: "Lane",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: makeFakeSession().session,
			sessionFile: tree.parkedFile,
		});

		await expect(
			createSessionOn(tree.laneFile, tempDir.path(), { agentId: "Lane", expectedAgentRef: null }),
		).rejects.toThrow(/already owned by another session generation/);

		// Nothing runs that journal, so the next resume of this transcript
		// rebuilds it in place. A claim left standing would outlive the failed
		// startup for the life of the process and divert that resume onto a
		// sibling file, which is the fork this branch exists to prevent.
		expect(sessionJournalLiveness(tree.laneFile)).toBe("free");
		const resumed = await SessionManager.open(tree.laneFile, path.dirname(tree.laneFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(resumed);
		resumed.claimForWriting();
		resumed.appendMessage({ role: "user", content: "after the failed startup", timestamp: Date.now() });
		await resumed.flush();
		expect(resumed.getSessionFile()).toBe(tree.laneFile);
		expect(jsonlFilesIn(path.join(tree.dir, "root"))).toEqual(["Lane.jsonl", "Parked.jsonl"]);
	});

	it("neither suppresses nor re-registers a subagent running in this process", async () => {
		using tempDir = TempDir.createSync("@omp-live-session-live-sub-");
		const tree = await buildTree(tempDir);
		await runLaneHere(tree.laneFile);
		// A spawned subagent of this process: its own ref, its own journal,
		// claimed by the loop that writes it.
		const manager = await SessionManager.open(
			tree.parkedFile,
			path.dirname(tree.parkedFile),
			new FileSessionStorage(),
			{
				suppressBreadcrumb: true,
				throwIfMissing: true,
			},
		);
		openManagers.push(manager);
		manager.claimForWriting();
		const worker = registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: makeFakeSession().session,
			sessionFile: tree.parkedFile,
			status: "running",
		});

		await ensurePersistedRoster(registry, tree.laneFile);
		await ensurePersistedRoster(registry, tree.laneFile);

		expect(registry.get("Parked")).toBe(worker);
		expect(registry.get("Parked")?.status).toBe("running");
		// It is a live agent, not a refused transcript: a message reaches it.
		const receipt = await bus.send({ from: MAIN_AGENT_ID, to: "Parked", body: "ping" });
		expect(receipt.outcome).toBe("injected");
		expect(revived).toEqual([]);
	});
});

describe("a session another omp process is running is not a revivable transcript", () => {
	let registry: AgentRegistryApi;
	let bus: IrcBusApi;
	let revived: string[];
	const openManagers: SessionManager[] = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registry = AgentRegistry.global();
		bus = IrcBus.global();
		revived = [];
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async (ref: AgentRef) => {
				if (!ref.sessionFile) return undefined;
				const revive: AgentReviver = async () => {
					revived.push(ref.id);
					return makeFakeSession().session;
				};
				return revive;
			},
			() => 0,
		);
	});

	afterEach(async () => {
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	/** This process is one pane of the tree; the holding process is another. */
	async function runSiblingPaneHere(sessionFile: string): Promise<FakeSession> {
		const manager = await SessionManager.open(sessionFile, path.dirname(sessionFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(manager);
		manager.claimForWriting();
		const main = makeFakeSession();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "Main",
			kind: "main",
			session: main.session,
			sessionFile,
		});
		return main;
	}

	it("leaves a live pane's transcript out of a second process's roster and refuses to revive it", async () => {
		using tempDir = TempDir.createSync("@omp-cross-process-live-");
		const tree = await buildTree(tempDir);
		const holder = await HoldingProcess.run(tempDir, tree.laneFile);
		try {
			await runSiblingPaneHere(tree.parkedFile);
			const before = await leaves(tree.laneFile);

			await ensurePersistedRoster(registry, tree.parkedFile);
			const receipt = await bus.send({ from: MAIN_AGENT_ID, to: "Lane", body: "status?" });

			expect(registry.get("Lane")).toBeUndefined();
			expect(receipt.outcome).toBe("failed");
			expect(receipt.error).toContain("another omp process is running");
			expect(revived).toEqual([]);
			// No clone of the running agent, by any name: nothing opened that
			// journal and nothing was diverted to a sibling file beside it.
			expect(await leaves(tree.laneFile)).toBe(before);
			expect(jsonlFilesIn(path.join(tree.dir, "root"))).toEqual(["Lane.jsonl", "Parked.jsonl"]);
		} finally {
			await holder.close();
		}
	}, 30_000);

	it("restores that transcript once the process running it exits", async () => {
		using tempDir = TempDir.createSync("@omp-cross-process-exited-");
		const tree = await buildTree(tempDir);
		const holder = await HoldingProcess.run(tempDir, tree.laneFile);
		await runSiblingPaneHere(tree.parkedFile);
		await ensurePersistedRoster(registry, tree.parkedFile);
		expect(registry.get("Lane")).toBeUndefined();

		await holder.close();
		// The call answers at once; the re-scan the exit starts restores Lane.
		await ensurePersistedRoster(registry, tree.parkedFile);
		await waitForPersistedRosterRefresh(registry);

		expect(registry.get("Lane")).toMatchObject({ status: "parked", session: null, sessionFile: tree.laneFile });
		const receipt = await bus.send({ from: MAIN_AGENT_ID, to: "Lane", body: "resume" });
		expect(receipt.outcome).toBe("revived");
		expect(revived).toEqual(["Lane"]);
	}, 30_000);

	it("restores the subagents a pane started while it ran once that pane exits", async () => {
		using tempDir = TempDir.createSync("@omp-cross-process-exited-children-");
		const tree = await buildTree(tempDir);
		const holder = await HoldingProcess.run(tempDir, tree.laneFile);
		await runSiblingPaneHere(tree.parkedFile);
		await ensurePersistedRoster(registry, tree.parkedFile);
		expect(registry.get("Lane")).toBeUndefined();
		// While it runs, the pane starts a subagent of its own, in Lane's
		// directory, which no scan has met. When the pane exits, the roster
		// checks Lane again and must walk what is below it too.
		const subFile = await writeTranscript(path.join(tree.dir, "root", "Lane"), "Lane.Sub", tree.dir);

		await holder.close();
		await ensurePersistedRoster(registry, tree.parkedFile);
		await waitForPersistedRosterRefresh(registry);

		expect(registry.get("Lane")).toMatchObject({ status: "parked", sessionFile: tree.laneFile });
		expect(registry.get("Lane.Sub")).toMatchObject({ status: "parked", sessionFile: subFile, parentId: "Lane" });
	}, 30_000);

	it("lists and revives a transcript of a store that keeps keys as given at the path of a file another process runs", async () => {
		using tempDir = TempDir.createSync("@omp-cross-process-other-store-");
		const tree = await buildTree(tempDir);
		const holder = await HoldingProcess.run(tempDir, tree.laneFile);
		try {
			const storage = new MemorySessionStorage();
			for (const file of [tree.rootFile, tree.laneFile, tree.parkedFile]) {
				storage.writeTextSync(file, fs.readFileSync(file, "utf8"));
			}

			await ensurePersistedRoster(registry, tree.rootFile, storage);
			const lane = registry.get("Lane");
			const listed = lane && { status: lane.status, sessionFile: lane.sessionFile };
			await AgentLifecycleManager.global().ensureLive("Lane");

			expect({ held: sessionJournalLiveness(tree.laneFile), listed, revived }).toEqual({
				held: "elsewhere",
				listed: { status: "parked", sessionFile: tree.laneFile },
				revived: ["Lane"],
			});
		} finally {
			await holder.close();
		}
	}, 30_000);
});
