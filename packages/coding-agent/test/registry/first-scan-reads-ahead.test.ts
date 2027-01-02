/**
 * The first roster scan of a tree of saved agents reads the transcripts it registers ahead of its turn.
 *
 * Each awaited read of a scan waits for a turn of the event loop, and in a busy process a turn lasts as long as the
 * slowest task the loop runs. Read one after another, a first scan of 10,950 saved helpers read about 4 a second.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { requirePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { scanPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-scan";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { openLeaseDb, userTurn } from "../session/sql-session-lease-fixture";

const TIMESTAMP = "2027-01-02T00:00:00.000Z";

function transcript(id: string, options: { stub?: boolean } = {}): string {
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: TIMESTAMP, cwd: "/project" };
	if (options.stub) return `${JSON.stringify(header)}\n`;
	return `${[
		header,
		{
			type: "session_init",
			id: "i1",
			timestamp: TIMESTAMP,
			task: `task of ${id}`,
			agent: "task",
			systemPrompt: "You help.",
		},
		{ type: "message", id: "m1", parentId: null, timestamp: TIMESTAMP, message: userTurn(`task of ${id}`) },
		{ type: "message", id: "m2", parentId: "m1", timestamp: TIMESTAMP, message: createAssistantMessage("done") },
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/**
 * Runs `call` while the event loop is busy, as in a process that runs many agents: each turn of the loop runs a task
 * that holds it `turnMs`. The task busy-waits on the clock and sets no timer; a call that waits for one turn per step
 * then takes at least `turnMs` a step, however fast the machine is.
 */
async function underBusyLoop<T>(turnMs: number, call: () => Promise<T>): Promise<{ value: T; ms: number }> {
	let done = false;
	const busy = () => {
		if (done) return;
		const end = performance.now() + turnMs;
		while (performance.now() < end) {}
		setImmediate(busy);
	};
	setImmediate(busy);
	const start = performance.now();
	try {
		const value = await call();
		return { value, ms: performance.now() - start };
	} finally {
		done = true;
	}
}

/** The registry's transcript refs, in the order they were registered, with what the scan read into them. */
function registered(): Array<{ id: string; status: string; parentId?: string; activity?: string }> {
	return AgentRegistry.global()
		.list()
		.filter(ref => ref.sessionFile !== null && ref.kind === "sub")
		.map(ref => ({ id: ref.id, status: ref.status, parentId: ref.parentId, activity: ref.activity }));
}

const live = { messages: [] } as unknown as AgentSession;
let tempDir: TempDir;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	tempDir = TempDir.createSync("@omp-first-scan-");
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	tempDir.removeSync();
});

/** A root transcript on disk with the children `names` in its folder; returns the root and the folder's listing order. */
function writeDiskTree(names: readonly string[]): { root: string; listed: string[] } {
	const root = tempDir.join("root.jsonl");
	const dir = root.slice(0, -6);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(root, transcript("root"));
	for (const name of names) fs.writeFileSync(path.join(dir, `${name}.jsonl`), transcript(name));
	// The scan registers in the order the folder lists, which is the filesystem's own.
	const listed = fs
		.readdirSync(dir)
		.filter(entry => entry.endsWith(".jsonl"))
		.map(entry => entry.slice(0, -".jsonl".length));
	return { root, listed };
}

const names = (count: number, prefix = "Helper") =>
	Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`);

describe("a first scan of many saved agents", () => {
	it("waits for few turns of a busy event loop, on disk", async () => {
		const { root } = writeDiskTree(names(500));
		const { ms } = await underBusyLoop(5, () => requirePersistedRoster(AgentRegistry.global(), root));
		expect(registered()).toHaveLength(500);
		// Read one after another, each transcript waited for more than one turn: over 3,000 ms here.
		expect(ms).toBeLessThan(1_500);
	}, 60_000);

	it("asks a store that reads many heads in one query for them in batches of 100, one query at a time", async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const root = db.dir.join("sessions", "-project-", "root.jsonl");
		await storage.writeText(root, transcript("root"));
		for (const name of names(250))
			await storage.writeText(path.join(root.slice(0, -6), `${name}.jsonl`), transcript(name));
		await storage.drain?.();
		let running = 0;
		let most = 0;
		const readTextHeads = storage.readTextHeads!.bind(storage);
		const heads = spyOn(storage, "readTextHeads").mockImplementation(async (files, prefixBytes) => {
			most = Math.max(most, ++running);
			try {
				return await readTextHeads(files, prefixBytes);
			} finally {
				running--;
			}
		});
		const scanLines = spyOn(storage, "scanLines");

		await requirePersistedRoster(AgentRegistry.global(), root, storage);

		expect(registered()).toHaveLength(250);
		expect(heads.mock.calls.map(([files]) => files.length)).toEqual([100, 100, 50]);
		expect(most).toBe(1);
		// No transcript of a child was read alone: each read of one is a query, several on PostgreSQL.
		expect(scanLines.mock.calls.filter(([file]) => path.basename(file) !== "root.jsonl")).toEqual([]);
	}, 60_000);
});

it("registers what a scan of one read after another registers, in the listing's order, with a slow first read", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const storage = await db.open();
	const root = db.dir.join("sessions", "-project-", "root.jsonl");
	const dir = root.slice(0, -6);
	await storage.writeText(root, transcript("root"));
	const children = names(40);
	for (const name of children) await storage.writeText(path.join(dir, `${name}.jsonl`), transcript(name));
	// A transcript with only its header (a session still opening), a tombstoned one, and a nested child.
	await storage.writeText(path.join(dir, "Opening.jsonl"), transcript("Opening", { stub: true }));
	await storage.writeText(path.join(dir, "Killed.jsonl"), transcript("Killed"));
	await storage.writeText(getAgentTombstonePath(path.join(dir, "Killed.jsonl")), "");
	await storage.writeText(path.join(dir, "Helper0003", "Helper0003.Sub.jsonl"), transcript("Helper0003.Sub"));
	await storage.drain?.();
	const listed = storage.listFilesSync(path.resolve(dir), "*.jsonl").map(file => path.basename(file, ".jsonl"));
	const first = listed[0];
	const exists = storage.exists.bind(storage);
	spyOn(storage, "exists").mockImplementation(async file => {
		// A real timer: the first transcript's read settles after the reads ahead of it.
		if (file === getAgentTombstonePath(path.join(path.resolve(dir), `${first}.jsonl`))) await Bun.sleep(300);
		return exists(file);
	});

	await requirePersistedRoster(AgentRegistry.global(), root, storage);

	const expected = listed
		.filter(name => name !== "Opening")
		.flatMap(name => {
			const own = {
				id: name,
				status: name === "Killed" ? "aborted" : "parked",
				parentId: "Main",
				activity: `task of ${name}`,
			};
			return name === "Helper0003"
				? [
						own,
						{
							id: "Helper0003.Sub",
							status: "parked",
							parentId: "Helper0003",
							activity: "task of Helper0003.Sub",
						},
					]
				: [own];
		});
	expect(registered()).toEqual(expected);
});

describe("a first scan of a store that reads many heads in one query", () => {
	/** A stored root with the children `children` (name and text), their outputs beside them on disk. */
	async function storedTree(children: ReadonlyArray<readonly [string, string]>) {
		const db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const root = db.dir.join("sessions", "-project-", "root.jsonl");
		const dir = path.resolve(root.slice(0, -6));
		await storage.writeText(root, transcript("root"));
		for (const [name, text] of children) await storage.writeText(path.join(dir, `${name}.jsonl`), text);
		await storage.drain?.();
		const listed = storage.listFilesSync(dir, "*.jsonl").map(file => path.basename(file, ".jsonl"));
		return { db, storage, root, dir, listed };
	}

	/**
	 * What the scan registered for each transcript ref, in order. The last activity is the transcript's modification
	 * time in `storage`, which differs between two stores written one after the other: it is compared with that.
	 */
	const refsRead = (storage?: SessionStorage) =>
		AgentRegistry.global()
			.list()
			.filter(ref => ref.kind === "sub")
			.map(ref => ({
				id: ref.id,
				status: ref.status,
				activity: ref.activity,
				createdAt: ref.createdAt,
				lastActivityIsStored:
					storage && ref.sessionFile ? ref.lastActivity === storage.statSync(ref.sessionFile).mtimeMs : undefined,
				history: ref.history,
			}));

	it("registers from the stored heads what reads of each transcript alone register", async () => {
		const timestamp = "2027-01-02T00:00:01.000Z";
		const line = (entry: object) => `${JSON.stringify(entry)}\n`;
		const header = (id: string) =>
			line({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd: "/p" });
		// A system prompt that carries the session_init record past the 256 KiB head, a multi-byte character across the cut.
		const longPrompt = "é".repeat(140 * 1024);
		const children: Array<[string, string]> = [
			...names(30).map(name => [name, transcript(name)] as [string, string]),
			["Short", transcript("Short")],
			// The session_init record is the last line, with no newline after it: the head cannot tell it is whole.
			[
				"NoNewline",
				`${header("NoNewline")}${line({ type: "session_init", id: "i", timestamp, task: "last task" }).trimEnd()}`,
			],
			[
				"LongInit",
				`${header("LongInit")}${line({ type: "session_init", id: "i", timestamp, task: "long task", systemPrompt: longPrompt })}`,
			],
			[
				"ModelFirst",
				`${header("ModelFirst")}${line({ type: "model_change", id: "c", timestamp, model: "p/m", role: "slow" })}${line({ type: "session_init", id: "i", timestamp, task: "model task", agent: "explore" })}`,
			],
			["Opening", header("Opening")],
		];
		const batched = await storedTree(children);
		const perFile = await storedTree(children);
		try {
			const readHeads = spyOn(batched.storage, "readTextHeads");
			const scanLines = spyOn(batched.storage, "scanLines");
			await requirePersistedRoster(AgentRegistry.global(), batched.root, batched.storage);
			const fromHeads = refsRead(batched.storage);
			expect(readHeads).toHaveBeenCalledTimes(1);
			// Only the transcripts whose head did not settle them were read alone; the root's own read is not a child's.
			const alone = scanLines.mock.calls.map(([file]) => path.basename(file)).filter(name => name !== "root.jsonl");
			expect(alone.sort()).toEqual(["LongInit.jsonl", "NoNewline.jsonl", "Opening.jsonl"]);

			AgentRegistry.resetGlobalForTests();
			// A batch that fails as a whole leaves each transcript to its own read, and the scan goes on.
			spyOn(perFile.storage, "readTextHeads").mockRejectedValue(new Error("connection lost"));
			await requirePersistedRoster(AgentRegistry.global(), perFile.root, perFile.storage);
			const alonePerFile = refsRead(perFile.storage);

			expect(fromHeads.map(ref => ref.id)).toEqual(batched.listed.filter(name => name !== "Opening"));
			expect(fromHeads.find(ref => ref.id === "LongInit")?.activity).toBe("long task");
			expect(fromHeads.find(ref => ref.id === "ModelFirst")?.history).toMatchObject({
				resolvedModel: "p/m",
				agent: "explore",
			});
			expect(fromHeads).toEqual(alonePerFile);
		} finally {
			await batched.db[Symbol.asyncDispose]();
			await perFile.db[Symbol.asyncDispose]();
		}
	});

	it("reads alone, at its turn, a transcript deleted or rewritten after its batch, and leaves a helper that started", async () => {
		const tree = await storedTree(names(30).map(name => [name, transcript(name)] as const));
		try {
			const { storage, root, dir, listed } = tree;
			const registry = AgentRegistry.global();
			const [deleted, rewritten, started, ended] = [listed[5], listed[9], listed[12], listed[14]];
			// Running when the scan begins, so the scan asks for no head of it.
			registry.register({
				id: ended,
				displayName: ended,
				kind: "sub",
				parentId: "Main",
				status: "running",
				session: live,
				sessionFile: path.join(dir, `${ended}.jsonl`),
				sessionStorage: storage,
			});
			const readTextHeads = storage.readTextHeads!.bind(storage);
			spyOn(storage, "readTextHeads").mockImplementation(async (files, prefixBytes) => {
				const heads = await readTextHeads(files, prefixBytes);
				// After the batch read: one transcript goes, one is written again with another task, a spawn claims one
				// id, and the running helper is released.
				await storage.unlink(path.join(dir, `${deleted}.jsonl`));
				await Bun.sleep(5); // a later modification time than the batch saw
				await storage.writeText(
					path.join(dir, `${rewritten}.jsonl`),
					transcript(rewritten).replace(`task of ${rewritten}`, "new task"),
				);
				registry.register({
					id: started,
					displayName: started,
					kind: "sub",
					parentId: "Main",
					status: "running",
					session: live,
					sessionFile: path.join(dir, `${started}.jsonl`),
					sessionStorage: storage,
				});
				registry.unregister(ended);
				return heads;
			});

			await requirePersistedRoster(registry, root, storage);

			expect(registry.get(deleted)).toBeUndefined();
			expect(registry.get(rewritten)?.activity).toBe("new task");
			expect(registry.get(started)?.session).toBe(live);
			expect(registry.get(ended)?.status).toBe("parked");
			expect(registry.get(ended)?.activity).toBe(`task of ${ended}`);
			expect(refsRead().filter(ref => ref.status === "parked")).toHaveLength(28);
		} finally {
			await tree.db[Symbol.asyncDispose]();
		}
	});

	it("ends between two batches when the session does", async () => {
		const tree = await storedTree(names(250).map(name => [name, transcript(name)] as const));
		try {
			const registry = AgentRegistry.global();
			const readHeads = spyOn(tree.storage, "readTextHeads");
			let disposed = false;
			const registerIfAvailable = registry.registerIfAvailable.bind(registry);
			spyOn(registry, "registerIfAvailable").mockImplementation((input, expected) => {
				const ref = registerIfAvailable(input, expected);
				if (registered().length === 100) disposed = true;
				return ref;
			});

			await scanPersistedSubagents(registry, tree.root, {
				hydrateHistory: false,
				storage: tree.storage,
				shouldContinue: () => !disposed,
			});

			expect(registered().map(ref => ref.id)).toEqual(tree.listed.slice(0, 100));
			// The first batch, and the one read ahead of its end; none after the session ended.
			expect(readHeads.mock.calls.length).toBeLessThanOrEqual(2);
		} finally {
			await tree.db[Symbol.asyncDispose]();
		}
	});

	it("reads ahead, in a scan of a subagent's tree, a transcript whose bare id another agent holds", async () => {
		const tree = await storedTree(names(30).map(name => [name, transcript(name)] as const));
		try {
			const { storage, root, dir } = tree;
			const registry = AgentRegistry.global();
			const taken = "Helper0003";
			// Another agent, running, holds the bare id: this scan registers the transcript under an id of its own.
			registry.register({
				id: taken,
				displayName: taken,
				kind: "sub",
				parentId: "Other",
				status: "running",
				session: live,
				sessionFile: path.join(dir, "elsewhere", `${taken}.jsonl`),
				sessionStorage: storage,
			});
			const scanLines = spyOn(storage, "scanLines");

			await scanPersistedSubagents(registry, root, { hydrateHistory: false, storage, rootParentId: "Sub" });

			const own = registry.list().find(ref => ref.sessionFile === path.join(dir, `${taken}.jsonl`));
			expect(own?.id).not.toBe(taken);
			expect(own?.activity).toBe(`task of ${taken}`);
			expect(registry.get(taken)?.session).toBe(live);
			// No transcript of a child was read alone: each read of one is a query.
			expect(scanLines.mock.calls.filter(([file]) => path.basename(file) !== "root.jsonl")).toEqual([]);
		} finally {
			await tree.db[Symbol.asyncDispose]();
		}
	});

	it("asks for one batch of heads at a time over nested directories too", async () => {
		// Three levels of 150 transcripts; the second transcript of each of the first two has the next level's.
		const levels = [names(150, "H")];
		for (let depth = 1; depth < 3; depth++) levels.push(names(150, `${levels[depth - 1][1]}.N`));
		const tree = await storedTree([]);
		try {
			const { storage, dir } = tree;
			let levelDir = dir;
			for (const level of levels) {
				for (const name of level) await storage.writeText(path.join(levelDir, `${name}.jsonl`), transcript(name));
				levelDir = path.join(levelDir, level[1]);
			}
			await storage.drain?.();
			let running = 0;
			let most = 0;
			const readTextHeads = storage.readTextHeads!.bind(storage);
			spyOn(storage, "readTextHeads").mockImplementation(async (files, prefixBytes) => {
				most = Math.max(most, ++running);
				try {
					// A slow store: each query holds 20 ms, long enough for the walk to reach a nested directory.
					await Bun.sleep(20);
					return await readTextHeads(files, prefixBytes);
				} finally {
					running--;
				}
			});

			await requirePersistedRoster(AgentRegistry.global(), tree.root, storage);

			expect(registered()).toHaveLength(450);
			// With a chain of queries for each directory, a nested directory's first query ran beside its parent's next.
			expect(most).toBe(1);
		} finally {
			await tree.db[Symbol.asyncDispose]();
		}
	});
});

it("stops at an unreadable transcript as a scan of one read after another does", async () => {
	const { root, listed } = writeDiskTree(names(20));
	const unreadable = listed[10];
	fs.chmodSync(path.join(root.slice(0, -6), `${unreadable}.jsonl`), 0o000);

	await expect(scanPersistedSubagents(AgentRegistry.global(), root, { hydrateHistory: false })).rejects.toMatchObject({
		code: "EACCES",
	});

	// The transcripts listed before it are registered; it and the ones after it, read ahead, are not.
	expect(registered().map(ref => ref.id)).toEqual(listed.slice(0, 10));
});

it("ends when the session does, with reads ahead still running and one of them failing", async () => {
	const { root, listed } = writeDiskTree(names(20));
	fs.chmodSync(path.join(root.slice(0, -6), `${listed[8]}.jsonl`), 0o000);
	const registry = AgentRegistry.global();
	let disposed = false;
	const registerIfAvailable = registry.registerIfAvailable.bind(registry);
	spyOn(registry, "registerIfAvailable").mockImplementation((input, expected) => {
		const ref = registerIfAvailable(input, expected);
		if (registered().length === 5) disposed = true;
		return ref;
	});

	await scanPersistedSubagents(registry, root, { hydrateHistory: false, shouldContinue: () => !disposed });

	expect(registered().map(ref => ref.id)).toEqual(listed.slice(0, 5));
});

it("leaves a helper that starts while its transcript is read ahead, and registers one that ended meanwhile", async () => {
	const { root, listed } = writeDiskTree(names(20));
	const registry = AgentRegistry.global();
	const [started, ended] = [listed[12], listed[14]];
	// Running when the scan begins, so the scan reads no transcript of it ahead.
	registry.register({
		id: ended,
		displayName: ended,
		kind: "sub",
		parentId: "Main",
		status: "running",
		session: live,
		sessionFile: path.join(root.slice(0, -6), `${ended}.jsonl`),
	});
	const registerIfAvailable = registry.registerIfAvailable.bind(registry);
	spyOn(registry, "registerIfAvailable").mockImplementation((input, expected) => {
		const ref = registerIfAvailable(input, expected);
		if (input.id === listed[2]) {
			// Both transcripts are read ahead, or left, by now: a spawn claims one id, and the other helper is released.
			registerIfAvailable(
				{
					id: started,
					displayName: started,
					kind: "sub",
					parentId: "Main",
					status: "running",
					session: live,
					sessionFile: path.join(root.slice(0, -6), `${started}.jsonl`),
				},
				null,
			);
			registry.unregister(ended);
		}
		return ref;
	});

	await scanPersistedSubagents(registry, root, { hydrateHistory: false });

	expect(registry.get(started)?.status).toBe("running");
	expect(registry.get(started)?.session).toBe(live);
	expect(registry.get(ended)?.status).toBe("parked");
	expect(registry.get(ended)?.activity).toBe(`task of ${ended}`);
	expect(registered().filter(ref => ref.status === "parked")).toHaveLength(19);
});
