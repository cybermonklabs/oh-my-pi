import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents, transcriptStamp } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { PersistedSubagentCosts, READ_SLICE_BYTES } from "@oh-my-pi/pi-coding-agent/registry/persisted-subagent-costs";
import { SubagentCostCache, sharedSubagentCostCache } from "@oh-my-pi/pi-coding-agent/registry/subagent-cost-cache";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { AgentCostSnapshot } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { getConfigRootDir, setAgentDir, setInteractiveHost, TempDir } from "@oh-my-pi/pi-utils";
import { getSubagentCostCacheDbPath } from "@oh-my-pi/pi-utils/dirs";

const TIMESTAMP = "2026-12-24T00:00:00.000Z";

/**
 * File storage that counts the bytes it reads from transcripts, its largest read, the passes that read a transcript
 * from its start to its end, and where each pass from the start ended, by chunked and by range reads.
 */
class CountingStorage extends FileSessionStorage {
	bytes = 0;
	fullReads = 0;
	largestRead = 0;
	/** Where each pass from byte 0 ended, in order, by file. */
	readonly passEnds = new Map<string, number[]>();
	/** Where each range pass from byte 0 has reached, by file. */
	readonly #passes = new Map<string, number>();

	reset(): void {
		this.bytes = 0;
		this.fullReads = 0;
	}

	#count(file: string, start: number, bytes: number, size: number): void {
		this.bytes += bytes;
		this.largestRead = Math.max(this.largestRead, bytes);
		const ends = this.passEnds.get(file) ?? [];
		this.passEnds.set(file, ends);
		if (start === 0) {
			this.#passes.set(file, 0);
			ends.push(0);
		}
		if (this.#passes.get(file) !== start) return;
		this.#passes.set(file, start + bytes);
		ends[ends.length - 1] = start + bytes;
		if (start + bytes === size) {
			this.fullReads++;
			this.#passes.delete(file);
		}
	}

	override async readBytesRange(file: string, start: number, bytes: number): Promise<Uint8Array> {
		const read = await super.readBytesRange(file, start, bytes);
		this.#count(file, start, read.byteLength, (await fs.stat(file)).size);
		return read;
	}

	override async *readChunks(file: string, from = 0, view?: "stored", maxBytes?: number): AsyncGenerator<Uint8Array> {
		const chunks = view ? super.readChunks(file, from, view, maxBytes) : super.readChunks(file, from);
		const size = (await fs.stat(file)).size;
		let at = from;
		for await (const chunk of chunks) {
			if (!(chunk instanceof Uint8Array)) {
				yield chunk;
				continue;
			}
			this.#count(file, at, chunk.byteLength, size);
			at += chunk.byteLength;
			yield chunk;
		}
	}
}

/**
 * Records of a finished subagent transcript: a header, then one assistant reply per cost, each padded to `pad` chars
 * (one count for every reply, or one per reply).
 */
function transcriptRecords(
	id: string,
	costs: readonly number[],
	pad: number | readonly number[] = 0,
): Record<string, unknown>[] {
	const records: Record<string, unknown>[] = [{ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd: "/" }];
	let parentId: string | null = null;
	for (const [index, cost] of costs.entries()) {
		const entryId = `a${index}`;
		records.push({
			type: "message",
			id: entryId,
			parentId,
			timestamp: TIMESTAMP,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "x".repeat(typeof pad === "number" ? pad : (pad[index] ?? 0)) }],
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "stop",
				usage: { input: 1, output: 1, totalTokens: 2, cost: { total: cost } },
			},
		});
		parentId = entryId;
	}
	return records;
}

async function writeTranscript(file: string, records: readonly Record<string, unknown>[]): Promise<number> {
	return Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
}

const WORKERS = 24;
/** Each worker's replies cost 0.25 + 0.5, over about 512 KB. */
const WORKER_COST = 0.75;

/**
 * A root whose tree holds 24 workers of about 512 KB, a nested helper (a reply, a side call and a copy of the reply:
 * 1.5) and the first worker's own advisor (2), which bill; the main session's own advisor, which counts as an agent but
 * bills nothing here; and a `.bak` copy, which neither counts nor bills.
 */
async function writeTree(root: string): Promise<{ rootFile: string; billed: Map<string, number>; expected: number }> {
	const rootFile = path.join(root, "main.jsonl");
	const dir = path.join(root, "main");
	await writeTranscript(rootFile, transcriptRecords("root", []));
	const billed = new Map<string, number>();
	for (let index = 0; index < WORKERS; index++) {
		const file = path.join(dir, `Worker${index}.jsonl`);
		billed.set(file, await writeTranscript(file, transcriptRecords(`Worker${index}`, [0.25, 0.5], 256_000)));
	}
	const helper = path.join(dir, "Worker0", "Helper.jsonl");
	const helperRecords = transcriptRecords("Helper", [1]);
	helperRecords.push(
		{ type: "model_usage", id: "m0", parentId: "a0", timestamp: TIMESTAMP, usage: { cost: { total: 0.5 } } },
		{ ...helperRecords[1], id: "c0", copyOf: "a0" },
	);
	billed.set(helper, await writeTranscript(helper, helperRecords));
	const nestedAdvisor = path.join(dir, "Worker0", "__advisor.jsonl");
	billed.set(nestedAdvisor, await writeTranscript(nestedAdvisor, transcriptRecords("Worker0-advisor", [2])));
	await writeTranscript(path.join(dir, "__advisor.jsonl"), transcriptRecords("main-advisor", [4]));
	await writeTranscript(path.join(dir, "Worker1.bak.jsonl"), transcriptRecords("Worker1", [32]));
	return { rootFile, billed, expected: WORKERS * WORKER_COST + 1.5 + 2 };
}

/**
 * A tracker over `rootFile` whose pauses record the stored bytes read since the one before, and call `onPause` with
 * the tracker and the pause's number (1 for the one before the first read).
 */
function tracker(
	rootFile: string,
	storage: CountingStorage,
	cache: SubagentCostCache | undefined,
	onPause?: (costs: PersistedSubagentCosts, pause: number) => void | Promise<void>,
) {
	const windows: number[] = [];
	let mark = storage.bytes;
	let changes = 0;
	const costs: PersistedSubagentCosts = new PersistedSubagentCosts(rootFile, {
		storage,
		shouldContinue: () => true,
		onChange: () => changes++,
		cache,
		pause: async () => {
			windows.push(storage.bytes - mark);
			mark = storage.bytes;
			await onPause?.(costs, windows.length);
		},
	});
	return { costs, windows, changes: () => changes };
}

const NONE_BILLED: ReadonlyMap<string, number> = new Map();

function restoreAgentDir(original: string | undefined): void {
	if (original) {
		setAgentDir(original);
	} else {
		setAgentDir(path.join(getConfigRootDir(), "agent"));
		delete process.env.PI_CODING_AGENT_DIR;
	}
}

describe("PersistedSubagentCosts", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	afterEach(() => restoreAgentDir(originalAgentDir));

	it("reads uncached transcripts only after a pause, a byte budget at a time, and each at most once", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-");
		const { rootFile, billed, expected } = await writeTree(dir.path());
		const cache = SubagentCostCache.open(path.join(dir.path(), "costs.db"));
		try {
			const storage = new CountingStorage();
			const cold = tracker(rootFile, storage, cache);
			await cold.costs.run();
			const billedBytes = [...billed.values()].reduce((sum, size) => sum + size, 0);
			// Nothing is read before the first pause; between two pauses the storage reads at most one budget.
			expect(cold.windows[0]).toBe(0);
			expect(cold.windows.length).toBeGreaterThan(2);
			for (const bytes of cold.windows) expect(bytes).toBeLessThanOrEqual(READ_SLICE_BYTES);
			expect(storage.largestRead).toBeLessThanOrEqual(READ_SLICE_BYTES);
			expect({ bytes: storage.bytes, fullReads: storage.fullReads }).toEqual({
				bytes: billedBytes,
				fullReads: billed.size,
			});
			const coldTotals = cold.costs.sync(NONE_BILLED, []);
			expect(coldTotals.cost).toBeCloseTo(expected, 10);
			expect(cold.changes()).toBeGreaterThan(0);
			// Every walked transcript is an agent, the main session's advisor too; the `.bak` copy is none.
			expect(coldTotals.agents).toBe(billed.size + 1);

			// A later run reads nothing and pauses never: every cost is cached at its transcript's stamp.
			storage.reset();
			const warm = tracker(rootFile, storage, cache);
			await warm.costs.run();
			expect({ bytes: storage.bytes, fullReads: storage.fullReads, pauses: warm.windows.length }).toEqual({
				bytes: 0,
				fullReads: 0,
				pauses: 0,
			});
			expect(warm.costs.sync(NONE_BILLED, []).cost).toBeCloseTo(expected, 10);

			// A transcript whose cost the total already holds through a ref counts once; one a ref holds is no extra agent.
			const worker0 = path.join(dir.path(), "main", "Worker0.jsonl");
			expect(warm.costs.sync(new Map([[worker0, WORKER_COST]]), [{ sessionFile: worker0 } as AgentRef])).toEqual({
				cost: expect.closeTo(expected - WORKER_COST, 10),
				agents: billed.size,
			});

			// A transcript written since is read again, and only it.
			const worker3 = path.join(dir.path(), "main", "Worker3.jsonl");
			await writeTranscript(worker3, transcriptRecords("Worker3", [0.25, 0.5, 1]));
			const longer = tracker(rootFile, storage, cache);
			await longer.costs.run();
			expect(storage.fullReads).toBe(1);
			expect(longer.costs.sync(NONE_BILLED, []).cost).toBeCloseTo(expected + 1, 10);

			// So is one rewritten to the same size: its mtime is part of its stamp.
			storage.reset();
			const worker4 = path.join(dir.path(), "main", "Worker4.jsonl");
			const size = (await fs.stat(worker4)).size;
			await writeTranscript(worker4, transcriptRecords("Worker4", [0.75, 0.5], 256_000));
			expect((await fs.stat(worker4)).size).toBe(size);
			const later = new Date(Date.now() + 60_000);
			await fs.utimes(worker4, later, later);
			const sameSize = tracker(rootFile, storage, cache);
			await sameSize.costs.run();
			expect(storage.fullReads).toBe(1);
			expect(sameSize.costs.sync(NONE_BILLED, []).cost).toBeCloseTo(expected + 1 + 0.5, 10);
		} finally {
			cache.close();
		}
	});

	it("leaves out a transcript a live session holds, as cost and as agent", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-live-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		const live = path.join(dir.path(), "main", "Live.jsonl");
		await writeTranscript(live, transcriptRecords("Live", [8]));
		await writeTranscript(path.join(dir.path(), "main", "Parked.jsonl"), transcriptRecords("Parked", [0.25, 0.5]));
		const manager = await SessionManager.open(live, path.dirname(live), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			manager.claimForWriting();
			const { costs } = tracker(rootFile, new CountingStorage(), undefined);
			await costs.run();
			expect(costs.sync(NONE_BILLED, [])).toEqual({ cost: expect.closeTo(WORKER_COST, 10), agents: 1 });
		} finally {
			await manager.close();
		}
	});

	it("counts a header-only journal as an agent only with a kill's tombstone, as the roster lists it", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-stub-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		await writeTranscript(path.join(dir.path(), "main", "Done.jsonl"), transcriptRecords("Done", [0.25, 0.5]));
		// An interrupted spawn's stub: the header SessionManager.open writes, and nothing after it.
		const stub = path.join(dir.path(), "main", "Stub.jsonl");
		await writeTranscript(stub, transcriptRecords("Stub", []));
		const { costs } = tracker(rootFile, new CountingStorage(), undefined);
		await costs.run();
		expect(costs.sync(NONE_BILLED, [])).toEqual({ cost: expect.closeTo(WORKER_COST, 10), agents: 1 });
		await Bun.write(`${stub}.tombstone`, "{}");
		expect(costs.sync(NONE_BILLED, []).agents).toBe(2);
	});

	it("knows each large transcript's verdict from a probe of its head before any full read", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-probe-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		// Two valid workers of about 4.4 MB, their first reply short, and a smaller stub of 80 non-message records of
		// 45 KB: the smallest, so it is read in full first, and a probe of its first MiB cannot decide it.
		for (const id of ["Big0", "Big1"]) {
			await writeTranscript(
				path.join(dir.path(), "main", `${id}.jsonl`),
				transcriptRecords(id, [0.25, 0.5, 1], [0, 2_200_000, 2_200_000]),
			);
		}
		const stubRecords = transcriptRecords("Stub", []);
		for (let index = 0; index < 80; index++) {
			stubRecords.push({
				type: "label",
				id: `l${index}`,
				parentId: null,
				timestamp: TIMESTAMP,
				text: "y".repeat(45_000),
			});
		}
		await writeTranscript(path.join(dir.path(), "main", "Stub.jsonl"), stubRecords);
		const storage = new CountingStorage();
		let agentsInFirstFullRead: number | undefined;
		const { costs } = tracker(rootFile, storage, undefined, (tracked, pause) => {
			// The probes take about 1.1 MiB, so the pause after the first budget comes inside the stub's full read.
			if (pause === 2) agentsInFirstFullRead = tracked.sync(NONE_BILLED, []).agents;
		});
		await costs.run();
		expect(agentsInFirstFullRead).toBe(2);
		expect(costs.sync(NONE_BILLED, [])).toEqual({ cost: expect.closeTo(2 * 1.75, 10), agents: 2 });
	});

	it("takes a cost the Agent Hub recorded after the walk instead of reading its transcript", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-meanwhile-");
		const { rootFile, billed, expected } = await writeTree(dir.path());
		const cache = SubagentCostCache.open(path.join(dir.path(), "costs.db"));
		try {
			const storage = new CountingStorage();
			const worker5 = path.join(dir.path(), "main", "Worker5.jsonl");
			// Between the walk and the first read, the Hub's history hydration records a cost for one transcript.
			const { costs } = tracker(rootFile, storage, cache, (_, pause) => {
				if (pause === 1) cache.record(worker5, transcriptStamp(worker5, storage)!, 9, false);
			});
			await costs.run();
			expect(storage.fullReads).toBe(billed.size - 1);
			expect(costs.sync(NONE_BILLED, []).cost).toBeCloseTo(expected - WORKER_COST + 9, 10);
		} finally {
			cache.close();
		}
	});

	it("caches no cost of a read it stopped part way", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-stopped-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		// 1 before the first budget's end, 2 after it.
		const big = path.join(dir.path(), "main", "Big.jsonl");
		await writeTranscript(big, transcriptRecords("Big", [1, 0, 2], [0, 3 * 1024 * 1024, 3 * 1024 * 1024]));
		const cache = SubagentCostCache.open(path.join(dir.path(), "costs.db"));
		try {
			const storage = new CountingStorage();
			// Stopped at the pause after the first budget, part way through the transcript.
			const stopped = tracker(rootFile, storage, cache, (costs, pause) => {
				if (pause === 2) costs.stop();
			});
			await stopped.costs.run();
			expect(stopped.windows.length).toBe(2);
			expect(cache.get(big)).toBeUndefined();
			expect(stopped.costs.sync(NONE_BILLED, []).cost).toBe(0);

			const again = tracker(rootFile, storage, cache);
			await again.costs.run();
			expect(again.costs.sync(NONE_BILLED, []).cost).toBeCloseTo(3, 10);
			expect(cache.get(big)?.cost).toBeCloseTo(3, 10);
		} finally {
			cache.close();
		}
	});

	it("reads a transcript growing during its read only up to the size its revision named", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-growing-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		const grow = path.join(dir.path(), "main", "Grow.jsonl");
		const size = await writeTranscript(grow, transcriptRecords("Grow", [0.25, 0.5], [0, 6 * 1024 * 1024]));
		const storage = new CountingStorage();
		const { costs } = tracker(rootFile, storage, undefined, async (_, pause) => {
			// Inside the full read: one more reply, costing 1, as a session writing the transcript appends one.
			if (pause === 2) await fs.appendFile(grow, `${JSON.stringify(transcriptRecords("Grow", [0, 0, 1])[3])}\n`);
		});
		await costs.run();
		// The probe's pass ends within its first window; the first full pass ends where the transcript did when it began.
		const fullPasses = (storage.passEnds.get(grow) ?? []).filter(end => end > 64 * 1024);
		expect(fullPasses[0]).toBe(size);
		expect(costs.sync(NONE_BILLED, []).cost).toBeCloseTo(1.75, 10);
	});

	it("keeps a transcript whose read a live session's write overtook, though that read found it missing", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-overtaken-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		const worker = path.join(dir.path(), "main", "Worker0.jsonl");
		await writeTranscript(worker, transcriptRecords("Worker0", [0.25, 0.5]));
		/** Its first range read of the worker waits for a gate, then finds the worker missing, as a read racing a move. */
		class RacedStorage extends CountingStorage {
			readonly entered = Promise.withResolvers<void>();
			readonly gate = Promise.withResolvers<void>();
			raced = false;
			missing = false;
			override async readBytesRange(file: string, start: number, bytes: number): Promise<Uint8Array> {
				if (file !== worker || this.raced) return super.readBytesRange(file, start, bytes);
				this.raced = true;
				this.entered.resolve();
				await this.gate.promise;
				this.missing = true;
				throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
			}
			override statSync(file: string) {
				if (file === worker && this.missing) {
					this.missing = false;
					throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
				}
				return super.statSync(file);
			}
		}
		const storage = new RacedStorage();
		const registry = new AgentRegistry();
		const costs = new PersistedSubagentCosts(rootFile, {
			storage,
			shouldContinue: () => true,
			onChange: () => {},
			registry,
			pause: async () => {},
		});
		const running = costs.run();
		await storage.entered.promise;
		// Resumed here while the read waits: its live session writes 1 more and goes again.
		const live = registry.register({
			id: "Worker0",
			displayName: "Worker0",
			kind: "sub",
			parentId: "Main",
			session: { dispose: async () => {} },
			sessionFile: worker,
			status: "idle",
		} as never);
		await writeTranscript(worker, transcriptRecords("Worker0", [0.25, 0.5, 1]));
		registry.unregister("Worker0", live);
		// A badge sync with no ref billing it queues a read behind the waiting one.
		costs.sync(NONE_BILLED, []);
		storage.gate.resolve();
		await running;
		await costs.whenIdle();
		expect(costs.sync(NONE_BILLED, [])).toEqual({ cost: expect.closeTo(1.75, 10), agents: 1 });
	});

	it("counts a journal the roster rejects for malformed records within its cap as no agent", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-malformed-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		await writeTranscript(path.join(dir.path(), "main", "Done.jsonl"), transcriptRecords("Done", [0.25, 0.5]));
		// A header, 63 malformed records, then a reply: the 64th record past the roster's cap.
		const [header, reply] = transcriptRecords("Junk", [0.25]);
		const junk = path.join(dir.path(), "main", "Junk.jsonl");
		await Bun.write(junk, `${JSON.stringify(header)}\n${"{malformed\n".repeat(63)}${JSON.stringify(reply)}\n`);
		const roster = new AgentRegistry();
		await registerPersistedSubagents(roster, rootFile, { storage: new FileSessionStorage() });
		expect({ done: roster.get("Done") !== undefined, junk: roster.get("Junk") !== undefined }).toEqual({
			done: true,
			junk: false,
		});
		const { costs } = tracker(rootFile, new CountingStorage(), undefined);
		await costs.run();
		expect(costs.sync(NONE_BILLED, []).agents).toBe(1);
	});

	it("reads a transcript again at a sync after its retry time when a read fails with an error that carries no code", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-uncoded-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		const worker = path.join(dir.path(), "main", "Worker0.jsonl");
		await writeTranscript(worker, transcriptRecords("Worker0", [0.25, 0.5]));
		/** Fails its first range read of the worker with a plain error, as a storage client's dropped socket does. */
		class DroppingStorage extends CountingStorage {
			dropped = false;
			override async readBytesRange(file: string, start: number, bytes: number): Promise<Uint8Array> {
				if (file === worker && !this.dropped) {
					this.dropped = true;
					throw new Error("socket hang up");
				}
				return super.readBytesRange(file, start, bytes);
			}
		}
		const { costs } = tracker(rootFile, new DroppingStorage(), undefined);
		await costs.run();
		expect(costs.sync(NONE_BILLED, [])).toEqual({ cost: 0, agents: 0 });
		// A sync a second and more later: past the failed read's retry time.
		setSystemTime(new Date(Date.now() + 1100));
		try {
			costs.sync(NONE_BILLED, []);
		} finally {
			setSystemTime();
		}
		await costs.whenIdle();
		expect(costs.sync(NONE_BILLED, [])).toEqual({ cost: expect.closeTo(WORKER_COST, 10), agents: 1 });
	});

	it("counts a transcript once whichever way its ref bills it, a killed revive's kept cost included", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-billing-");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		const worker = path.join(dir.path(), "main", "Worker0.jsonl");
		// The run before the resume: 0.75.
		await writeTranscript(worker, transcriptRecords("Worker0", [0.25, 0.5]));
		const { costs } = tracker(rootFile, new CountingStorage(), undefined);
		await costs.run();
		const registry = new AgentRegistry();
		const observers = new SessionObserverRegistry();
		const sessionCosts = new WeakMap<object, AgentCostSnapshot>();
		const total = (): number => {
			const billedSessionFiles = new Map<string, number>();
			const refs = registry.list();
			const own = sumSubagentTreeCost({
				refs,
				observers,
				rootSessionFile: rootFile,
				rootSessionId: "root",
				sessionCosts,
				billedSessionFiles,
			});
			return own + costs.sync(billedSessionFiles, refs).cost;
		};
		// A parked ref the roster scan restored without its history bills nothing: the transcript's cost counts.
		const restored = registry.register({
			id: "Worker0",
			displayName: "Worker0",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: worker,
			status: "parked",
			history: { rootSessionId: "root" },
		} as never);
		expect(total()).toBeCloseTo(WORKER_COST, 10);
		registry.unregister("Worker0", restored);

		// Revived here: its session's lifetime usage is the earlier 0.75 and 1 more.
		const session = {
			getSessionStats: () => ({
				tokens: { input: 0, output: 0, cacheWrite: 0 },
				assistantMessages: 0,
				toolCalls: 0,
			}),
			sessionManager: { getUsageStatistics: () => ({ cost: 1.75, subagentCost: 0 }) },
		};
		const revived = registry.register({
			id: "Worker0",
			displayName: "Worker0",
			kind: "sub",
			parentId: "Main",
			session,
			sessionFile: worker,
			status: "idle",
			history: { rootSessionId: "root" },
		} as never);
		expect(total()).toBeCloseTo(1.75, 10);
		// Killed (or its worker exited, or its run aborted): the session detaches without a cost written at park, and
		// the cost kept from its session bills it.
		registry.detachSession("Worker0", revived);
		registry.setStatus("Worker0", "aborted", revived);
		expect(total()).toBeCloseTo(1.75, 10);
	});

	it("reads none of the transcripts the Agent Hub's history hydration has read", async () => {
		using dir = TempDir.createSync("@omp-persisted-subagent-costs-hub-");
		setAgentDir(path.join(dir.path(), "agent"));
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		for (let index = 0; index < 4; index++) {
			const file = path.join(dir.path(), "main", `Worker${index}.jsonl`);
			await writeTranscript(file, transcriptRecords(`Worker${index}`, [0.25, 0.5]));
		}
		const storage = new CountingStorage();
		await registerPersistedSubagents(new AgentRegistry(), rootFile, { storage });
		storage.reset();
		const hub = tracker(rootFile, storage, sharedSubagentCostCache());
		await hub.costs.run();
		expect({ bytes: storage.bytes, pauses: hub.windows.length }).toEqual({ bytes: 0, pauses: 0 });
		expect(hub.costs.sync(NONE_BILLED, [])).toEqual({ cost: expect.closeTo(4 * WORKER_COST, 10), agents: 4 });
	});
});

/** The result of `run`, the error it threw, and how long it took. */
function timed<T>(run: () => T): { value?: T; error?: unknown; ms: number } {
	const start = performance.now();
	try {
		const value = run();
		return { value, ms: performance.now() - start };
	} catch (error) {
		return { error, ms: performance.now() - start };
	}
}

/**
 * Another process that opens the SQLite database at `dbPath`, runs `sql` (which takes a lock and keeps it), and holds
 * that lock until `release()` ends its stdin; `release()` resolves once the process has exited, and again at once.
 */
async function holdLock(dbPath: string, sql: string): Promise<{ release(): Promise<void> }> {
	const script = [
		'const { Database } = require("bun:sqlite");',
		"const db = new Database(process.env.LOCK_DB);",
		"db.exec(process.env.LOCK_SQL);",
		'process.stdout.write("locked\\n");',
		"await Bun.stdin.text();",
		"db.close();",
	].join("\n");
	const child = Bun.spawn([process.execPath, "-e", script], {
		env: { ...process.env, LOCK_DB: dbPath, LOCK_SQL: sql },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	// Ready once its whole first line is out; a holder that fails to take the lock is ended here.
	const reader = child.stdout.getReader();
	let ready = "";
	while (!ready.includes("\n")) {
		const { value, done } = await reader.read();
		if (done) break;
		ready += new TextDecoder().decode(value);
	}
	reader.releaseLock();
	if (ready !== "locked\n") {
		child.kill();
		throw new Error(`the lock holder did not start: ${await new Response(child.stderr).text()}`);
	}
	let released: Promise<unknown> | undefined;
	return {
		async release() {
			released ??= (async () => {
				child.stdin.end();
				await child.exited;
			})();
			await released;
		},
	};
}

describe("SubagentCostCache", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	afterEach(() => restoreAgentDir(originalAgentDir));

	it("sets a corrupt store aside and starts an empty one", async () => {
		using dir = TempDir.createSync("@omp-subagent-cost-cache-corrupt-");
		const dbPath = path.join(dir.path(), "costs.db");
		await Bun.write(dbPath, "SQLite format 3\u0000".padEnd(8192, "\u0001"));
		const cache = SubagentCostCache.open(dbPath);
		try {
			expect((await fs.readdir(dir.path())).some(name => name.startsWith("costs.db.corrupt-"))).toBe(true);
			cache.record("/root/main/Worker.jsonl", "10:1", 0.5, false);
			expect(cache.get("/root/main/Worker.jsonl")).toEqual({ stamp: "10:1", cost: 0.5, headerOnly: false });
		} finally {
			cache.close();
		}
	});

	it("runs uncached when the shared store cannot open", async () => {
		using dir = TempDir.createSync("@omp-subagent-cost-cache-unopenable-");
		// The agent directory is a file, so the cache directory cannot be made in it.
		const agentDir = path.join(dir.path(), "agent");
		await Bun.write(agentDir, "not a directory");
		setAgentDir(agentDir);
		expect(sharedSubagentCostCache()).toBeUndefined();
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		await writeTranscript(path.join(dir.path(), "main", "Worker0.jsonl"), transcriptRecords("Worker0", [0.25, 0.5]));
		const { costs } = tracker(rootFile, new CountingStorage(), sharedSubagentCostCache());
		await costs.run();
		expect(costs.sync(NONE_BILLED, []).cost).toBeCloseTo(WORKER_COST, 10);
	});

	it("shares one store between two writers", () => {
		using dir = TempDir.createSync("@omp-subagent-cost-cache-writers-");
		const dbPath = path.join(dir.path(), "costs.db");
		const first = SubagentCostCache.open(dbPath);
		const second = SubagentCostCache.open(dbPath);
		try {
			first.record("/root/main/A.jsonl", "1:1", 1, false);
			second.record("/root/main/B.jsonl", "2:2", 2, true);
			first.record("/root/main/B.jsonl", "3:3", 3, false);
			expect(second.get("/root/main/A.jsonl")).toEqual({ stamp: "1:1", cost: 1, headerOnly: false });
			expect(Object.fromEntries(second.tree("/root/main"))).toEqual({
				"/root/main/A.jsonl": { stamp: "1:1", cost: 1, headerOnly: false },
				"/root/main/B.jsonl": { stamp: "3:3", cost: 3, headerOnly: false },
			});
			// Another tree's entries stay out of this one's.
			second.record("/root/mainly/C.jsonl", "4:4", 4, false);
			expect([...first.tree("/root/main").keys()].sort()).toEqual(["/root/main/A.jsonl", "/root/main/B.jsonl"]);
		} finally {
			first.close();
			second.close();
		}
	});

	it("opens, looks up and records without waiting while another process holds the write lock", async () => {
		using dir = TempDir.createSync("@omp-subagent-cost-cache-locked-");
		const dbPath = path.join(dir.path(), "costs.db");
		const rootFile = path.join(dir.path(), "main.jsonl");
		await writeTranscript(rootFile, transcriptRecords("root", []));
		const worker = path.join(dir.path(), "main", "Worker0.jsonl");
		await writeTranscript(worker, transcriptRecords("Worker0", [0.25, 0.5]));
		// The store exists with an entry before the lock is taken.
		const seed = SubagentCostCache.open(dbPath);
		seed.record(path.join(dir.path(), "main", "Seen.jsonl"), "1:1", 1, false);
		seed.close();
		// An interactive host's connections wait 5 s for a lock by default.
		const interactive = setInteractiveHost(true);
		let lock: { release(): Promise<void> } | undefined;
		let cache: SubagentCostCache | undefined;
		try {
			lock = await holdLock(dbPath, "BEGIN IMMEDIATE");
			const open = timed(() => SubagentCostCache.open(dbPath));
			expect({ fast: open.ms < 250, error: open.error }).toEqual({ fast: true, error: undefined });
			cache = open.value!;
			const tree = timed(() => cache!.tree(path.join(dir.path(), "main")));
			expect(tree.ms).toBeLessThan(250);
			expect(tree.value?.size).toBe(1);
			const record = timed(() => cache!.record("/root/main/B.jsonl", "2:2", 2, false));
			expect(record.ms).toBeLessThan(250);
			// Pending in this process meanwhile.
			expect(cache.get("/root/main/B.jsonl")).toEqual({ stamp: "2:2", cost: 2, headerOnly: false });

			// A tracker's walk, read and record keep the event loop turning: a real ticker measures that loop itself.
			let last = performance.now();
			let largestGap = 0;
			let ticks = 0;
			const ticker = setInterval(() => {
				const now = performance.now();
				largestGap = Math.max(largestGap, now - last);
				last = now;
				ticks++;
			}, 5);
			try {
				const { costs } = tracker(rootFile, new CountingStorage(), cache);
				await costs.run();
				expect(costs.sync(NONE_BILLED, []).cost).toBeCloseTo(WORKER_COST, 10);
				// At least one turn of the ticker after the run, so its gaps cover the whole run.
				await Bun.sleep(10);
			} finally {
				clearInterval(ticker);
			}
			expect(ticks).toBeGreaterThan(0);
			expect(largestGap).toBeLessThan(250);

			// Once the lock is free, the next write takes what waited with it.
			await lock.release();
			cache.record("/root/main/C.jsonl", "3:3", 3, false);
			const reader = SubagentCostCache.open(dbPath);
			try {
				expect(reader.get(worker)).toMatchObject({ cost: WORKER_COST, headerOnly: false });
				expect(reader.get("/root/main/B.jsonl")).toEqual({ stamp: "2:2", cost: 2, headerOnly: false });
			} finally {
				reader.close();
			}
		} finally {
			await lock?.release();
			cache?.close();
			setInteractiveHost(interactive);
		}
	}, 30_000);

	it("marks a resumed tree's entries seen only while no other process holds the write lock", async () => {
		using dir = TempDir.createSync("@omp-subagent-cost-cache-seen-");
		const dbPath = path.join(dir.path(), "costs.db");
		const seed = SubagentCostCache.open(dbPath);
		seed.record("/root/main/A.jsonl", "1:1", 1, false);
		seed.close();
		// Marked two days ago, so a lookup of its tree marks it again.
		const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 24 * 60 * 60;
		const db = new Database(dbPath);
		db.run("UPDATE subagent_transcripts SET seen_at = ?", [twoDaysAgo]);
		db.close();
		const seenAt = (): number => {
			const reader = new Database(dbPath, { readonly: true });
			try {
				return (
					reader.query<{ seen_at: number }, []>("SELECT seen_at FROM subagent_transcripts").get()?.seen_at ?? 0
				);
			} finally {
				reader.close();
			}
		};
		const interactive = setInteractiveHost(true);
		const cache = SubagentCostCache.open(dbPath);
		let lock: { release(): Promise<void> } | undefined;
		try {
			lock = await holdLock(dbPath, "BEGIN IMMEDIATE");
			const tree = timed(() => cache.tree("/root/main"));
			expect(tree.ms).toBeLessThan(250);
			expect(tree.value?.get("/root/main/A.jsonl")?.cost).toBe(1);
			await lock.release();
			expect(seenAt()).toBe(twoDaysAgo);
			cache.tree("/root/main");
			expect(seenAt()).toBeGreaterThan(twoDaysAgo);
		} finally {
			await lock?.release();
			cache.close();
			setInteractiveHost(interactive);
		}
	}, 30_000);

	it("answers at once while another process holds an exclusive lock, and opens once it is free", async () => {
		using dir = TempDir.createSync("@omp-subagent-cost-cache-exclusive-");
		setAgentDir(path.join(dir.path(), "agent"));
		const dbPath = getSubagentCostCacheDbPath();
		await fs.mkdir(path.dirname(dbPath), { recursive: true });
		// A writer of a rollback-journal store holds the exclusive lock even readers wait for, as a process making
		// the store does before its first commit.
		const interactive = setInteractiveHost(true);
		let lock: { release(): Promise<void> } | undefined;
		try {
			lock = await holdLock(dbPath, "PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; CREATE TABLE held (n INTEGER);");
			const open = timed(() => SubagentCostCache.open(dbPath));
			expect(open.ms).toBeLessThan(250);
			expect(open.error).toMatchObject({ code: expect.stringMatching(/^SQLITE_BUSY/) });
			const shared = timed(() => sharedSubagentCostCache());
			expect({ ms: shared.ms < 250, cache: shared.value }).toEqual({ ms: true, cache: undefined });
			await lock.release();
			// The shared cache opens again once a second has passed since the busy open.
			setSystemTime(new Date(Date.now() + 1100));
			try {
				expect(sharedSubagentCostCache()).toBeInstanceOf(SubagentCostCache);
			} finally {
				setSystemTime();
			}
		} finally {
			await lock?.release();
			setInteractiveHost(interactive);
		}
	}, 30_000);
});
