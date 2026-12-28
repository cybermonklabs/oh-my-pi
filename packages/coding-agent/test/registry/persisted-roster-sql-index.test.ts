import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	ensurePersistedRoster,
	lookOnceMore,
	RosterLoadingError,
	registerPersistedSubagents,
	setRosterLookupWaitForTests,
	waitForPersistedMetadataForTests,
} from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { ReadTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

/**
 * A resumed session whose subagent transcripts are rows of a SQL store: a
 * first roster scan that read each one before it registered it made the
 * first `read agent://<name>` and `write agent://<name>` of a session with
 * thousands of them wait for many minutes, and Esc could not end the wait.
 */

const timestamp = "2026-12-20T00:00:00.000Z";
/** When the worker of `index` started: its header's time, which a parked row dates it by. */
const startedAt = (index: number) => `2026-12-20T00:${String(index % 60).padStart(2, "0")}:00.000Z`;
const header = (cwd: string, time = timestamp) =>
	JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: crypto.randomUUID(), timestamp: time, cwd });
/** A system prompt the size of a real subagent's, so a transcript is far larger than a header. */
const systemPrompt = "You are a careful engineer. ".repeat(1_000);

function workerId(index: number): string {
	return `Worker${String(index).padStart(4, "0")}`;
}

/** Worker `index`'s transcript: it started at {@link startedAt} and its one turn ended at `turnAt`. */
function childTranscript(cwd: string, index: number, turnAt = timestamp): string {
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: null,
		timestamp: startedAt(index),
		systemPrompt: [systemPrompt],
		task: `# Target\nWorker ${index}: check one thing.`,
		tools: ["read"],
		agent: "task",
	});
	const turn = JSON.stringify({
		type: "message",
		id: "m1",
		parentId: "init",
		timestamp: turnAt,
		message: {
			role: "assistant",
			content: [{ type: "text", text: `done ${index}` }],
			timestamp: 1,
			stopReason: "stop",
		},
	});
	return `${header(cwd, startedAt(index))}\n${init}\n${turn}\n`;
}

/** A transcript holding only its header, `bytes` long: past the size a scan reads before it registers one. */
function longHeader(cwd: string, bytes: number): string {
	const base = Buffer.byteLength(`${header("")}\n`);
	return `${header("x".repeat(bytes - base))}\n`;
}

interface Store {
	storage: SqlSessionStorage;
	client: InstanceType<typeof SQL>;
	root: string;
	agentDir: string;
	cwd: string;
}

async function buildStore(dir: TempDir, count: number, rootName = "root"): Promise<Store> {
	const cwd = dir.path();
	const root = path.join(cwd, `${rootName}.jsonl`);
	const agentDir = root.slice(0, -".jsonl".length);
	const client = new SQL("sqlite::memory:");
	const storage = await SqlSessionStorage.create({ client });
	await storage.writeText(root, `${header(cwd)}\n`);
	for (let index = 0; index < count; index++) {
		await storage.writeText(path.join(agentDir, `${workerId(index)}.jsonl`), childTranscript(cwd, index));
	}
	return { storage, client, root, agentDir, cwd };
}

/**
 * The transcripts of `store` read through it from now on, by path, with the reads that were for history.
 * It records a read when it is asked for: installed after a hold, it sees the reads the hold keeps waiting.
 */
function recordReads(store: Store): { paths: Set<string>; wholeReads: Set<string> } {
	const paths = new Set<string>();
	const wholeReads = new Set<string>();
	const storage = store.storage;
	const slices = storage.readTextSlices.bind(storage);
	spyOn(storage, "readTextSlices").mockImplementation((file, ...rest) => {
		paths.add(file);
		return slices(file, ...rest);
	});
	const from = storage.readTextFrom.bind(storage);
	spyOn(storage, "readTextFrom").mockImplementation((file, ...rest) => {
		paths.add(file);
		return from(file, ...rest);
	});
	const chunks = storage.readChunks;
	spyOn(storage, "readChunks").mockImplementation((file: string, ...rest: unknown[]) => {
		paths.add(file);
		// A read with no byte limit is a whole read: a history read.
		if (rest[2] === undefined) wholeReads.add(file);
		return Reflect.apply(chunks, storage, [file, ...rest]);
	});
	const text = storage.readText;
	spyOn(storage, "readText").mockImplementation((file: string, ...rest: unknown[]) => {
		paths.add(file);
		wholeReads.add(file);
		return Reflect.apply(text, storage, [file, ...rest]);
	});
	return { paths, wholeReads };
}

interface Held {
	/** Resolves with the first held path once a call for it reaches the gate. */
	entered: Promise<string>;
	release(): void;
}

/** Hold the metadata reads of the transcripts `held` picks at a gate, before they read, until released. */
function holdReads(store: Store, held: (file: string) => boolean): Held {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<string>();
	const pass = async <T>(file: string, read: () => Promise<T>): Promise<T> => {
		if (held(file)) {
			entered.resolve(file);
			await gate.promise;
		}
		return read();
	};
	const storage = store.storage;
	const slices = storage.readTextSlices.bind(storage);
	storage.readTextSlices = (file, ...rest) => pass(file, () => slices(file, ...rest));
	const from = storage.readTextFrom.bind(storage);
	storage.readTextFrom = (file, ...rest) => pass(file, () => from(file, ...rest));
	return { entered: entered.promise, release: () => gate.resolve() };
}

/** Hold every metadata read of a subagent transcript but `except`'s. */
function holdChildReads(store: Store, except?: string): () => void {
	return holdReads(
		store,
		file => file.startsWith(`${store.agentDir}${path.sep}`) && path.basename(file) !== `${except}.jsonl`,
	).release;
}

/** Hold the store's directory loads, which every roster scan of it starts with. */
function holdDirectoryLoads(store: Store): Held {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<string>();
	const load = store.storage.load.bind(store.storage);
	store.storage.load = async scope => {
		entered.resolve(store.agentDir);
		await gate.promise;
		return load(scope);
	};
	return { entered: entered.promise, release: () => gate.resolve() };
}

/**
 * Hold the store's lookup of the key above the root transcript: finding the root of the caller's tree asks the
 * store whether each parent transcript exists, by its key, before any roster scan starts.
 */
function holdRootLookup(store: Store): Held {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<string>();
	const parent = `${path.dirname(store.root)}.jsonl`;
	const exists = store.storage.exists.bind(store.storage);
	store.storage.exists = async file => {
		if (file === parent) {
			entered.resolve(file);
			await gate.promise;
		}
		return exists(file);
	};
	return { entered: entered.promise, release: () => gate.resolve() };
}

function toolSession(store: Store, registry?: AgentRegistryApi): ToolSession {
	return {
		cwd: store.cwd,
		hasUI: false,
		getSessionFile: () => store.root,
		getArtifactsDir: () => store.agentDir,
		getSessionSpawns: () => "*",
		getAgentId: () => MAIN_AGENT_ID,
		agentRegistry: registry,
		settings: Settings.isolated(),
		sessionManager: { getStorage: () => store.storage } as unknown as SessionManager,
	} as unknown as ToolSession;
}

function readTool(store: Store): ReadTool {
	return new ReadTool(toolSession(store));
}

function registerMain(registry: AgentRegistryApi, sessionFile: string): void {
	registry.register({
		id: MAIN_AGENT_ID,
		displayName: "Main",
		kind: "main",
		session: null,
		sessionFile,
		status: "running",
	});
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find(part => part.type === "text")?.text ?? "";
}

/**
 * `promise`'s outcome, or "pending" when it has not settled within `ms`. The bounds these tests check are real time
 * (the roster lookup bound), so the wait that tells a bounded call from a hung one is real time too.
 */
async function within<T>(promise: Promise<T>, ms: number): Promise<{ value: T } | { error: unknown } | "pending"> {
	return Promise.race([
		promise.then(
			value => ({ value }),
			error => ({ error }),
		),
		Bun.sleep(ms).then(() => "pending" as const),
	]);
}

/** The error `promise` rejected with within `ms`; fails the test when it fulfilled or is still pending. */
async function rejection(promise: Promise<unknown>, ms: number): Promise<unknown> {
	const outcome = await within(promise, ms);
	expect(outcome).not.toBe("pending");
	expect(outcome).toHaveProperty("error");
	return outcome !== "pending" && "error" in outcome ? outcome.error : undefined;
}

/** The value `promise` fulfilled with within `ms`; fails the test when it rejected or is still pending. */
async function fulfilment<T>(promise: Promise<T>, ms: number): Promise<T> {
	const outcome = await within(promise, ms);
	expect(outcome).not.toBe("pending");
	expect(outcome).toHaveProperty("value");
	if (outcome === "pending" || !("value" in outcome)) throw new Error("no value");
	return outcome.value;
}

describe("persisted roster on a SQL store", () => {
	const clients: Array<InstanceType<typeof SQL>> = [];
	const releases: Array<() => void> = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(async () => {
		setRosterLookupWaitForTests(undefined);
		for (const release of releases.splice(0)) release();
		await waitForPersistedMetadataForTests();
		for (const client of clients.splice(0)) await client.end();
	});

	it("answers the first read of agent://<name> while every other transcript's read is held", async () => {
		using dir = TempDir.createSync("@omp-roster-index-answer-");
		const store = await buildStore(dir, 300);
		clients.push(store.client);
		releases.push(holdChildReads(store, workerId(150)));
		// Installed after the hold, so it sees the reads the hold keeps waiting too.
		const reads = recordReads(store);
		const result = await fulfilment(
			readTool(store).execute("first-read", { path: `agent://${workerId(150)}` }),
			10_000,
		);
		// Its progress, from its own transcript.
		expect(firstText(result)).toContain("done 150");
		expect(
			AgentRegistry.global()
				.list()
				.filter(ref => ref.status === "parked"),
		).toHaveLength(300);
		const own = path.join(store.agentDir, `${workerId(150)}.jsonl`);
		const childReads = [...reads.paths].filter(file => file.startsWith(`${store.agentDir}${path.sep}`));
		expect(childReads).toContain(own);
		// The background reader reads one transcript at a time: the one held at its gate is the only other.
		expect(childReads.filter(file => file !== own).length).toBeLessThanOrEqual(1);
	}, 30_000);

	it("fills each parked row's task and start time from its transcript in the background", async () => {
		using dir = TempDir.createSync("@omp-roster-index-fill-");
		const store = await buildStore(dir, 40);
		clients.push(store.client);
		const release = holdChildReads(store);
		releases.push(release);
		await fulfilment(ensurePersistedRoster(AgentRegistry.global(), store.root, store.storage), 10_000);
		// Registered from the store's index: dated by its write time, its task still to read.
		const file = path.join(store.agentDir, `${workerId(7)}.jsonl`);
		const before = AgentRegistry.global().get(workerId(7));
		expect(before).toMatchObject({ status: "parked", createdAt: store.storage.statSync(file).mtimeMs });
		expect(before?.activity).toBeUndefined();
		release();
		await waitForPersistedMetadataForTests();
		const ref = AgentRegistry.global().get(workerId(7));
		expect(ref).toMatchObject({
			status: "parked",
			activity: "Worker 7: check one thing.",
			createdAt: Date.parse(startedAt(7)),
		});
		expect(ref?.history).toMatchObject({ agent: "task" });
	}, 30_000);

	it("does not offer a transcript that holds only its header", async () => {
		using dir = TempDir.createSync("@omp-roster-index-stub-");
		const store = await buildStore(dir, 3);
		clients.push(store.client);
		await store.storage.writeText(path.join(store.agentDir, "Starting.jsonl"), `${header(store.cwd)}\n`);
		const release = holdChildReads(store, "Starting");
		releases.push(release);
		// Every registration, also one the scan or the background reader would take back.
		const registered: string[] = [];
		const stop = AgentRegistry.global().onChange(event => {
			if (event.type === "registered") registered.push(event.ref.id);
		});
		try {
			await fulfilment(ensurePersistedRoster(AgentRegistry.global(), store.root, store.storage), 10_000);
			expect(AgentRegistry.global().get(workerId(1))).toMatchObject({ status: "parked" });
			release();
			await waitForPersistedMetadataForTests();
			// Read before it is registered, so it is never offered, not even for a moment.
			expect(registered).toContain(workerId(1));
			expect(registered).not.toContain("Starting");
			expect(AgentRegistry.global().get("Starting")).toBeUndefined();
		} finally {
			stop();
		}
	}, 30_000);

	it("drops a row whose transcript its later read finds is only a long header, and reads it before it offers it again", async () => {
		using dir = TempDir.createSync("@omp-roster-index-long-stub-");
		const store = await buildStore(dir, 3);
		clients.push(store.client);
		const stub = path.join(store.agentDir, "LongStub.jsonl");
		await store.storage.writeText(stub, longHeader(store.cwd, 20_000));
		const release = holdChildReads(store);
		releases.push(release);
		await ensurePersistedRoster(AgentRegistry.global(), store.root, store.storage);
		// Too large to read before it is registered: listed until its read.
		expect(AgentRegistry.global().get("LongStub")).toMatchObject({ status: "parked" });
		release();
		await waitForPersistedMetadataForTests();
		expect(AgentRegistry.global().get("LongStub")).toBeUndefined();
		const reads = recordReads(store);
		const registered: string[] = [];
		const stop = AgentRegistry.global().onChange(event => {
			if (event.type === "registered") registered.push(event.ref.id);
		});
		try {
			await registerPersistedSubagents(AgentRegistry.global(), store.root, { storage: store.storage });
			await waitForPersistedMetadataForTests();
		} finally {
			stop();
		}
		// The next scan reads it, as it reads a short transcript, and offers it not even for a moment.
		expect([...reads.paths].filter(file => path.basename(file) === "LongStub.jsonl")).toEqual([stub]);
		expect(registered).not.toContain("LongStub");
		expect(AgentRegistry.global().get("LongStub")).toBeUndefined();
	}, 30_000);

	it("offers a transcript of one store at the path and stamp of another store's long header", async () => {
		using dir = TempDir.createSync("@omp-roster-index-two-stores-");
		const first = await buildStore(dir, 1);
		const second = await buildStore(dir, 1);
		clients.push(first.client, second.client);
		const shared = path.join(first.agentDir, "Shared.jsonl");
		const valid = childTranscript(second.cwd, 7);
		// The same size and write time in both stores: the same stamp at the same path.
		const now = spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
		try {
			await first.storage.writeText(shared, longHeader(first.cwd, Buffer.byteLength(valid)));
			await second.storage.writeText(shared, valid);
		} finally {
			now.mockRestore();
		}
		const [a, b] = [first.storage.statSync(shared), second.storage.statSync(shared)];
		expect([a.size, a.mtimeMs]).toEqual([b.size, b.mtimeMs]);
		const firstRegistry = new AgentRegistry();
		await ensurePersistedRoster(firstRegistry, first.root, first.storage);
		await waitForPersistedMetadataForTests();
		expect(firstRegistry.get("Shared")).toBeUndefined();
		const secondRegistry = new AgentRegistry();
		await ensurePersistedRoster(secondRegistry, second.root, second.storage);
		await waitForPersistedMetadataForTests();
		expect(secondRegistry.get("Shared")).toMatchObject({ status: "parked", activity: "Worker 7: check one thing." });
	}, 30_000);

	it("keeps a row whose transcript was written in full while its read found only a header", async () => {
		using dir = TempDir.createSync("@omp-roster-index-stub-written-");
		const store = await buildStore(dir, 1);
		clients.push(store.client);
		const stub = path.join(store.agentDir, "LongStub.jsonl");
		await store.storage.writeText(stub, longHeader(store.cwd, 20_000));
		// The read of a transcript with no init ends on a window read from its start, which reads it whole and is
		// the last read: hold its answer.
		const gate = Promise.withResolvers<void>();
		const lastRead = Promise.withResolvers<void>();
		releases.push(() => gate.resolve());
		const from = store.storage.readTextFrom.bind(store.storage);
		store.storage.readTextFrom = async (file, ...rest) => {
			const read = await from(file, ...rest);
			if (file === stub) {
				lastRead.resolve();
				await gate.promise;
			}
			return read;
		};
		await ensurePersistedRoster(AgentRegistry.global(), store.root, store.storage);
		// Its read found the header; the agent's records land before that read answers.
		await lastRead.promise;
		await store.storage.writeText(stub, childTranscript(store.cwd, 7));
		gate.resolve();
		await waitForPersistedMetadataForTests();
		expect(AgentRegistry.global().get("LongStub")).toMatchObject({
			status: "parked",
			activity: "Worker 7: check one thing.",
		});
	}, 30_000);

	it("keeps a row another process wrote in full while its read found only a header", async () => {
		using dir = TempDir.createSync("@omp-roster-index-stub-other-writer-");
		// Two stores on one database, as two processes have: the other writes through its own connection.
		const dsn = `sqlite://${dir.join("sessions.db")}`;
		const client = new SQL(dsn);
		clients.push(client);
		const storage = await SqlSessionStorage.create({ client });
		const otherClient = new SQL(dsn);
		clients.push(otherClient);
		const other = await SqlSessionStorage.create({ client: otherClient });
		const cwd = dir.path();
		const root = path.join(cwd, "root.jsonl");
		const stub = path.join(root.slice(0, -".jsonl".length), "LongStub.jsonl");
		await storage.writeText(root, `${header(cwd)}\n`);
		await storage.writeText(stub, longHeader(cwd, 20_000));
		// Hold the answer of the last read, the window read from the start.
		const gate = Promise.withResolvers<void>();
		const lastRead = Promise.withResolvers<void>();
		releases.push(() => gate.resolve());
		const from = storage.readTextFrom.bind(storage);
		storage.readTextFrom = async (file, ...rest) => {
			const read = await from(file, ...rest);
			if (file === stub) {
				lastRead.resolve();
				await gate.promise;
			}
			return read;
		};
		await ensurePersistedRoster(AgentRegistry.global(), root, storage);
		await lastRead.promise;
		// The agent's records land through the other store; this store's index has not seen them.
		await other.writeText(stub, childTranscript(cwd, 7));
		gate.resolve();
		await waitForPersistedMetadataForTests();
		expect(AgentRegistry.global().get("LongStub")).toMatchObject({
			status: "parked",
			activity: "Worker 7: check one thing.",
		});
	}, 30_000);

	it("keeps what a session that ran a parked row wrote when the row's delayed read ends after it", async () => {
		using dir = TempDir.createSync("@omp-roster-index-attached-");
		const store = await buildStore(dir, 3);
		clients.push(store.client);
		const target = path.join(store.agentDir, `${workerId(1)}.jsonl`);
		const held = holdReads(store, file => file === target);
		releases.push(held.release);
		const registry = AgentRegistry.global();
		await ensurePersistedRoster(registry, store.root, store.storage);
		await held.entered;
		const ref = registry.get(workerId(1));
		if (!ref) throw new Error("expected a parked row");
		// A revive ran it and parked it again while its read waited.
		const session = {} as AgentSessionHandle;
		expect(registry.attachSession(ref.id, session, undefined, ref)).toBe(true);
		expect(registry.setHistory(ref.id, { agent: "live-agent" })).toBe(true);
		expect(registry.detachSession(ref.id, session)).toBe(true);
		held.release();
		await waitForPersistedMetadataForTests();
		expect(registry.get(workerId(1))?.history?.agent).toBe("live-agent");
		// A row no session ran takes what its read found.
		expect(registry.get(workerId(2))?.history?.agent).toBe("task");
	}, 30_000);

	it("dates a row that a session ran while its delayed read waited by its transcript's start", async () => {
		using dir = TempDir.createSync("@omp-roster-index-attached-start-");
		const store = await buildStore(dir, 3);
		clients.push(store.client);
		const target = path.join(store.agentDir, `${workerId(1)}.jsonl`);
		// Worker 1 started at 00:01:00 and its turn ended 12 s later.
		await store.storage.writeText(target, childTranscript(store.cwd, 1, "2026-12-20T00:01:12.000Z"));
		const held = holdReads(store, file => file === target);
		releases.push(held.release);
		const registry = AgentRegistry.global();
		await ensurePersistedRoster(registry, store.root, store.storage);
		await held.entered;
		const ref = registry.get(workerId(1));
		if (!ref) throw new Error("expected a parked row");
		// Dated by the store's write time until its read ends.
		expect(ref.createdAt).not.toBe(Date.parse(startedAt(1)));
		// A revive ran it and parked it again while its read waited; attaching keeps the start time.
		const session = {} as AgentSessionHandle;
		expect(registry.attachSession(ref.id, session, undefined, ref)).toBe(true);
		expect(registry.setHistory(ref.id, { agent: "live-agent" })).toBe(true);
		expect(registry.detachSession(ref.id, session)).toBe(true);
		held.release();
		await waitForPersistedMetadataForTests();
		expect(registry.get(workerId(1))).toMatchObject({
			createdAt: Date.parse(startedAt(1)),
			history: { agent: "live-agent" },
		});
		await registerPersistedSubagents(registry, store.root, { storage: store.storage });
		expect(registry.get(workerId(1))?.history?.metrics?.durationMs).toBe(12_000);
	}, 30_000);

	it("reads histories only for a caller that asks, each row with the start time its transcript gives", async () => {
		using dir = TempDir.createSync("@omp-roster-index-history-");
		const store = await buildStore(dir, 20);
		clients.push(store.client);
		// Worker 3 started at 00:03:00 and its turn ended 12 s later.
		await store.storage.writeText(
			path.join(store.agentDir, `${workerId(3)}.jsonl`),
			childTranscript(store.cwd, 3, "2026-12-20T00:03:12.000Z"),
		);
		const reads = recordReads(store);
		await ensurePersistedRoster(AgentRegistry.global(), store.root, store.storage);
		const histories = [...reads.wholeReads].filter(file => file.startsWith(`${store.agentDir}${path.sep}`));
		expect(histories).toEqual([]);
		// The status line's tree cost asks for them while the rows' metadata may still be on its way.
		await registerPersistedSubagents(AgentRegistry.global(), store.root, { storage: store.storage });
		const ref = AgentRegistry.global().get(workerId(3));
		expect(ref?.history?.metrics?.requests).toBe(1);
		expect(ref?.createdAt).toBe(Date.parse(startedAt(3)));
		expect(ref?.history?.metrics?.durationMs).toBe(12_000);
	}, 30_000);

	it("reads a row's history again after its metadata read failed, with the start time its transcript gives", async () => {
		using dir = TempDir.createSync("@omp-roster-index-history-fault-");
		const store = await buildStore(dir, 2);
		clients.push(store.client);
		const target = path.join(store.agentDir, `${workerId(1)}.jsonl`);
		await store.storage.writeText(target, childTranscript(store.cwd, 1, "2026-12-20T00:01:12.000Z"));
		let failing = true;
		const fault = () => Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
		const slices = store.storage.readTextSlices.bind(store.storage);
		store.storage.readTextSlices = async (file, ...rest) => {
			if (failing && file === target) throw fault();
			return slices(file, ...rest);
		};
		const from = store.storage.readTextFrom.bind(store.storage);
		store.storage.readTextFrom = async (file, ...rest) => {
			if (failing && file === target) throw fault();
			return from(file, ...rest);
		};
		const registry = AgentRegistry.global();
		await ensurePersistedRoster(registry, store.root, store.storage);
		await waitForPersistedMetadataForTests();
		await registerPersistedSubagents(registry, store.root, { storage: store.storage });
		// Every metadata read failed: the row still dates itself by the store's write time.
		expect(registry.get(workerId(1))?.createdAt).not.toBe(Date.parse(startedAt(1)));
		expect(registry.get(workerId(1))?.history?.metrics?.durationMs).not.toBe(12_000);
		failing = false;
		await registerPersistedSubagents(registry, store.root, { storage: store.storage });
		expect(registry.get(workerId(1))?.createdAt).toBe(Date.parse(startedAt(1)));
		expect(registry.get(workerId(1))?.history?.metrics?.durationMs).toBe(12_000);
	}, 30_000);

	it("ends a read of agent://<name> that waits for the roster when the lookup bound passes", async () => {
		using dir = TempDir.createSync("@omp-roster-index-bound-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		releases.push(holdDirectoryLoads(store).release);
		setRosterLookupWaitForTests(200);
		const error = await rejection(readTool(store).execute("bounded", { path: `agent://${workerId(2)}` }), 5_000);
		expect(String(error)).toMatch(/still loading/);
	}, 30_000);

	it("ends a read of agent://<name> whose root lookup outlasts the lookup bound", async () => {
		using dir = TempDir.createSync("@omp-roster-index-root-bound-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		releases.push(holdRootLookup(store).release);
		setRosterLookupWaitForTests(200);
		const error = await rejection(readTool(store).execute("bounded", { path: `agent://${workerId(2)}` }), 5_000);
		expect(String(error)).toMatch(/still loading/);
	}, 30_000);

	it("ends a read of history://<name> whose root lookup outlasts the lookup bound", async () => {
		using dir = TempDir.createSync("@omp-roster-index-history-root-bound-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		releases.push(holdRootLookup(store).release);
		setRosterLookupWaitForTests(200);
		const error = await rejection(readTool(store).execute("bounded", { path: `history://${workerId(2)}` }), 5_000);
		expect(String(error)).toMatch(/still loading/);
	}, 30_000);

	it("ends a read of agent://<name> that waits for the roster when the caller aborts", async () => {
		using dir = TempDir.createSync("@omp-roster-index-abort-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		const held = holdDirectoryLoads(store);
		releases.push(held.release);
		const controller = new AbortController();
		const call = readTool(store).execute("aborted", { path: `agent://${workerId(2)}` }, controller.signal);
		await held.entered;
		controller.abort(new Error("Esc"));
		const error = await rejection(call, 2_000);
		expect((error as Error).name).toBe("AbortError");
	}, 30_000);

	it("ends a read of agent://<name> whose root lookup waits when the caller aborts", async () => {
		using dir = TempDir.createSync("@omp-roster-index-root-abort-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		const held = holdRootLookup(store);
		releases.push(held.release);
		const controller = new AbortController();
		const call = readTool(store).execute("aborted", { path: `agent://${workerId(2)}` }, controller.signal);
		await held.entered;
		controller.abort(new Error("Esc"));
		const error = await rejection(call, 2_000);
		expect((error as Error).name).toBe("AbortError");
	}, 30_000);

	it("ends a lookup at the deadline of the tool call it is part of", async () => {
		using dir = TempDir.createSync("@omp-roster-index-shared-deadline-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		releases.push(holdDirectoryLoads(store).release);
		// The lookup's own bound is far off; the call's deadline, set before its other waits, is near.
		setRosterLookupWaitForTests(10_000);
		const error = await rejection(
			lookOnceMore(AgentRegistry.global(), () => undefined, {
				sessionFile: store.root,
				storage: store.storage,
				bound: { deadline: performance.now() + 150 },
			}),
			3_000,
		);
		expect(error).toBeInstanceOf(RosterLoadingError);
		expect((error as RosterLoadingError).rootSessionFile).toBe(store.root);
	}, 30_000);

	it("ends a read of agent://<name> at its call's deadline when the root lookup took most of it", async () => {
		using dir = TempDir.createSync("@omp-roster-index-call-deadline-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		const scan = holdDirectoryLoads(store);
		releases.push(scan.release);
		const root = holdRootLookup(store);
		releases.push(root.release);
		setRosterLookupWaitForTests(2_000);
		const started = performance.now();
		const call = readTool(store).execute("deadline", { path: `agent://${workerId(2)}` });
		await root.entered;
		// The root lookup answers 1.6 s into the call's 2 s; the roster it then waits for never loads.
		setTimeout(root.release, Math.max(0, started + 1_600 - performance.now()));
		const scanEntered = scan.entered.then(() => performance.now() - started);
		const error = await rejection(call, 8_000);
		const elapsed = performance.now() - started;
		expect(String(error)).toMatch(/still loading/);
		// The call got past the root lookup into the roster's scan, which it then waited for.
		const enteredAt = await fulfilment(scanEntered, 0);
		expect(enteredAt).toBeGreaterThanOrEqual(1_500);
		expect(enteredAt).toBeLessThan(elapsed);
		// One bound for the call ends it near 2 s; a bound counted again from the look would end it near 3.6 s.
		expect(elapsed).toBeLessThan(3_000);
	}, 30_000);

	it("ends a message to a parked subagent that waits for the roster when the lookup bound passes", async () => {
		using dir = TempDir.createSync("@omp-roster-index-send-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		const registry = AgentRegistry.global();
		registerMain(registry, store.root);
		releases.push(holdDirectoryLoads(store).release);
		setRosterLookupWaitForTests(200);
		const result = await fulfilment(
			executeSend(
				{ registry, senderId: MAIN_AGENT_ID, sessionFileHint: store.root, storage: store.storage },
				{ to: workerId(2), message: "hello", progress: false },
			),
			5_000,
		);
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/still loading/);
	}, 30_000);

	it("ends a message whose root lookup outlasts the lookup bound", async () => {
		using dir = TempDir.createSync("@omp-roster-index-send-root-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		const registry = AgentRegistry.global();
		registerMain(registry, store.root);
		releases.push(holdRootLookup(store).release);
		setRosterLookupWaitForTests(200);
		const result = await fulfilment(
			executeSend(
				{ registry, senderId: MAIN_AGENT_ID, sessionFileHint: store.root, storage: store.storage },
				{ to: workerId(2), message: "hello", progress: false },
			),
			5_000,
		);
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/still loading/);
	}, 30_000);

	it("does not deliver a message whose roster wait passed its bound to another tree's or store's agent of that name", async () => {
		using dir = TempDir.createSync("@omp-roster-index-send-tree-");
		const store = await buildStore(dir, 0, "caller");
		clients.push(store.client);
		const foreignRoot = path.join(store.cwd, "foreign.jsonl");
		const foreignWorker = path.join(store.cwd, "foreign", "Worker.jsonl");
		const ownWorker = path.join(store.agentDir, "Worker.jsonl");
		await store.storage.writeText(foreignRoot, `${header(store.cwd)}\n`);
		await store.storage.writeText(foreignWorker, childTranscript(store.cwd, 1));
		await store.storage.writeText(ownWorker, childTranscript(store.cwd, 2));
		const registry = AgentRegistry.global();
		registerMain(registry, store.root);
		// Another session tree of this process was scanned first: its parked Worker holds the name.
		await ensurePersistedRoster(registry, foreignRoot, store.storage);
		expect(registry.get("Worker")?.sessionFile).toBe(foreignWorker);
		// A parked agent of the caller's tree and store that the registry holds already.
		registry.register({
			id: "Mine",
			displayName: "Mine",
			kind: "sub",
			session: null,
			sessionFile: path.join(store.agentDir, "Mine.jsonl"),
			status: "parked",
			storage: store.storage,
		});
		// An agent of another store whose transcript has the same key as one in the caller's tree.
		const twin = await buildStore(dir, 0, "twin");
		clients.push(twin.client);
		const twinFile = path.join(store.agentDir, "Twin.jsonl");
		await twin.storage.writeText(twinFile, childTranscript(store.cwd, 3));
		registry.register({
			id: "Twin",
			displayName: "Twin",
			kind: "sub",
			session: null,
			sessionFile: twinFile,
			status: "parked",
			storage: twin.storage,
		});
		const sent: string[] = [];
		spyOn(IrcBus.global(), "send").mockImplementation(async message => {
			sent.push(`${message.to}:${registry.get(message.to)?.sessionFile}`);
			return { to: message.to, outcome: "injected" };
		});
		const { release } = holdDirectoryLoads(store);
		releases.push(release);
		setRosterLookupWaitForTests(200);
		const send = (to: string) =>
			executeSend(
				{ registry, senderId: MAIN_AGENT_ID, sessionFileHint: store.root, storage: store.storage },
				{ to, message: "hello", progress: false },
			);
		for (const name of ["Worker", "Twin"]) {
			const refused = await fulfilment(send(name), 5_000);
			expect(refused.isError).toBe(true);
			expect(firstText(refused)).toMatch(/still loading/);
		}
		// Another tree's killed agent takes the name while a send to it waits for the roster: messaging it
		// would reopen it.
		const toKilled = send("Killed");
		registry.register({
			id: "Killed",
			displayName: "Killed",
			kind: "sub",
			session: null,
			sessionFile: path.join(store.cwd, "foreign", "Killed.jsonl"),
			status: "aborted",
			storage: store.storage,
		});
		const refused = await fulfilment(toKilled, 5_000);
		expect(refused.isError).toBe(true);
		expect(firstText(refused)).toMatch(/still loading/);
		expect(sent).toEqual([]);
		// The caller's own parked agent takes a message while its roster loads.
		const own = await fulfilment(send("Mine"), 5_000);
		expect(own.isError).toBe(false);
		expect(sent).toEqual([`Mine:${path.join(store.agentDir, "Mine.jsonl")}`]);
		// With the caller's tree scanned, its own Worker takes the name and the message.
		release();
		await ensurePersistedRoster(registry, store.root, store.storage);
		const delivered = await fulfilment(send("Worker"), 5_000);
		expect(delivered.isError).toBe(false);
		expect(sent.at(-1)).toBe(`Worker:${ownWorker}`);
	}, 30_000);

	it("delivers nothing for a write agent://<name> the caller aborted while it waited for the roster", async () => {
		using dir = TempDir.createSync("@omp-roster-index-write-abort-");
		const store = await buildStore(dir, 5);
		clients.push(store.client);
		const registry = AgentRegistry.global();
		registerMain(registry, store.root);
		const sent: string[] = [];
		spyOn(IrcBus.global(), "send").mockImplementation(async message => {
			sent.push(message.to);
			return { to: message.to, outcome: "injected" };
		});
		const held = holdDirectoryLoads(store);
		releases.push(held.release);
		const controller = new AbortController();
		// No job manager: the write tool sends while the call runs.
		const call = new WriteTool(toolSession(store, registry)).execute(
			"aborted-send",
			{ path: `agent://${workerId(2)}`, content: "hello" },
			controller.signal,
		);
		await held.entered;
		controller.abort(new Error("Esc"));
		const error = await rejection(call, 2_000);
		expect((error as Error).name).toBe("AbortError");
		// The roster the send waited for loads after the abort; the send must not go on to deliver.
		held.release();
		await ensurePersistedRoster(registry, store.root, store.storage);
		// Nothing signals a send that does not happen: give one that went on past the roster time to reach the bus.
		await Bun.sleep(100);
		expect(registry.get(workerId(2))).toMatchObject({ status: "parked" });
		expect(sent).toEqual([]);
	}, 30_000);

	it("offers at the next scan a row another process wrote in full after its read refreshed it", async () => {
		using dir = TempDir.createSync("@omp-roster-index-stub-late-writer-");
		const dsn = `sqlite://${dir.join("sessions.db")}`;
		const client = new SQL(dsn);
		clients.push(client);
		const storage = await SqlSessionStorage.create({ client });
		const otherClient = new SQL(dsn);
		clients.push(otherClient);
		const other = await SqlSessionStorage.create({ client: otherClient });
		const cwd = dir.path();
		const root = path.join(cwd, "root.jsonl");
		const stub = path.join(root.slice(0, -".jsonl".length), "LongStub.jsonl");
		await storage.writeText(root, `${header(cwd)}\n`);
		await storage.writeText(stub, longHeader(cwd, 20_000));
		// The agent's records land through the other store just after this store refreshed the row, before the
		// reader decides on it: this store's index has not seen them.
		const refresh = storage.refresh.bind(storage);
		let wrote = false;
		storage.refresh = async scope => {
			await refresh(scope);
			if (!wrote && scope?.paths?.includes(stub)) {
				wrote = true;
				await other.writeText(stub, childTranscript(cwd, 7));
			}
		};
		const registry = AgentRegistry.global();
		await ensurePersistedRoster(registry, root, storage);
		await waitForPersistedMetadataForTests();
		expect(wrote).toBe(true);
		// The next scan reads it before it offers it, as it reads a short transcript: it holds records now.
		await registerPersistedSubagents(registry, root, { storage });
		await waitForPersistedMetadataForTests();
		expect(registry.get("LongStub")).toMatchObject({ status: "parked", activity: "Worker 7: check one thing." });
	}, 30_000);

	it("keeps a row killed while its read refreshed it after finding only a header", async () => {
		using dir = TempDir.createSync("@omp-roster-index-stub-killed-");
		const store = await buildStore(dir, 1);
		clients.push(store.client);
		const stub = path.join(store.agentDir, "LongStub.jsonl");
		await store.storage.writeText(stub, longHeader(store.cwd, 20_000));
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		releases.push(() => gate.resolve());
		const refresh = store.storage.refresh.bind(store.storage);
		store.storage.refresh = async scope => {
			if (scope?.paths?.includes(stub)) {
				entered.resolve();
				await gate.promise;
			}
			return refresh(scope);
		};
		const registry = AgentRegistry.global();
		await ensurePersistedRoster(registry, store.root, store.storage);
		await entered.promise;
		const ref = registry.get("LongStub");
		if (!ref) throw new Error("expected a parked row");
		// Killed while the reader refreshes its row.
		expect(await AgentLifecycleManager.global().release(ref.id, ref, { tombstone: true })).toBe(true);
		expect(ref.status).toBe("aborted");
		gate.resolve();
		await waitForPersistedMetadataForTests();
		expect(registry.get("LongStub")).toBe(ref);
		expect(ref.status).toBe("aborted");
	}, 30_000);

	it("dates a killed row reopened before its delayed read by its transcript's start", async () => {
		using dir = TempDir.createSync("@omp-roster-index-reopened-");
		const store = await buildStore(dir, 3);
		clients.push(store.client);
		const target = path.join(store.agentDir, `${workerId(1)}.jsonl`);
		// Worker 1 started at 00:01:00 and its turn ended 12 s later.
		await store.storage.writeText(target, childTranscript(store.cwd, 1, "2026-12-20T00:01:12.000Z"));
		const held = holdReads(store, file => file === target);
		releases.push(held.release);
		const registry = AgentRegistry.global();
		await ensurePersistedRoster(registry, store.root, store.storage);
		await held.entered;
		const killed = registry.get(workerId(1));
		if (!killed) throw new Error("expected a parked row");
		// Killed, then reopened to be revived (the lifecycle's reopen), while its read waited: the reopened
		// generation copies the start time the scan took from the store's write time.
		expect(registry.setStatus(killed.id, "aborted", killed)).toBe(true);
		const reopened = registry.reopen(killed.id, killed);
		if (!reopened) throw new Error("expected a reopened generation");
		expect(reopened.createdAt).toBe(killed.createdAt);
		expect(reopened.createdAt).not.toBe(Date.parse(startedAt(1)));
		held.release();
		await waitForPersistedMetadataForTests();
		expect(registry.get(workerId(1))).toBe(reopened);
		expect(reopened.createdAt).toBe(Date.parse(startedAt(1)));
		await registerPersistedSubagents(registry, store.root, { storage: store.storage });
		expect(registry.get(workerId(1))?.history?.metrics?.durationMs).toBe(12_000);
	}, 30_000);
});
