import { expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { transcriptStamp } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { PersistedSubagentCosts } from "@oh-my-pi/pi-coding-agent/registry/persisted-subagent-costs";
import { SubagentCostCache } from "@oh-my-pi/pi-coding-agent/registry/subagent-cost-cache";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { type VibeParentSession, VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { AgentCostSnapshot } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import type { NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { getConfigRootDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { deterministic, generateEveryKindSession } from "../session/resume-tail-fixture";

/** Each transcript's two assistant replies: 0.125 + 0.375. */
const TRANSCRIPT_COST = 0.5;

/** File storage that counts the subagent-transcript bytes it reads, and the passes that took a transcript whole. */
class MeasuredStorage extends FileSessionStorage {
	bytes = 0;
	fullReads = 0;
	/** Where each range pass from byte 0 has reached, by file. */
	readonly #passes = new Map<string, number>();

	constructor(private readonly transcriptSizes: ReadonlyMap<string, number>) {
		super();
	}

	reset(): void {
		this.bytes = 0;
		this.fullReads = 0;
	}

	override async readBytesRange(file: string, start: number, bytes: number): Promise<Uint8Array> {
		const read = await super.readBytesRange(file, start, bytes);
		const size = this.transcriptSizes.get(file);
		if (size === undefined) return read;
		this.bytes += read.byteLength;
		if (start === 0) this.#passes.set(file, 0);
		if (this.#passes.get(file) === start) {
			this.#passes.set(file, start + read.byteLength);
			if (start + read.byteLength === size) {
				this.fullReads++;
				this.#passes.delete(file);
			}
		}
		return read;
	}

	override async *readChunks(file: string, from = 0, view?: "stored", maxBytes?: number): AsyncGenerator<Uint8Array> {
		const chunks = view ? super.readChunks(file, from, view, maxBytes) : super.readChunks(file, from);
		const size = this.transcriptSizes.get(file);
		let bytes = 0;
		for await (const chunk of chunks) {
			bytes += chunk.byteLength;
			if (size !== undefined) {
				this.bytes += chunk.byteLength;
				if (from === 0 && bytes === size) this.fullReads++;
			}
			yield chunk;
		}
	}

	override async readTextSlices(
		file: string,
		prefix: number,
		suffix: number,
		keepBom?: boolean,
	): Promise<[string, string]> {
		const result = await super.readTextSlices(file, prefix, suffix, keepBom);
		const size = this.transcriptSizes.get(file);
		if (size !== undefined) {
			const bytes = Buffer.byteLength(result[0]) + Buffer.byteLength(result[1]);
			this.bytes += bytes;
			if (bytes === size) this.fullReads++;
		}
		return result;
	}
}

/** A finished subagent's transcript, `pad` chars per reply: two assistant replies with usage. */
function transcript(id: string, cwd: string, timestamp: string, pad: number): string {
	const content = [{ type: "text", text: "x".repeat(pad) }];
	const message = (entryId: string, parentId: string, cost: number) => ({
		type: "message",
		id: entryId,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			content,
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: { input: 10, output: 20, totalTokens: 30, cost: { total: cost } },
		},
	});
	return `${[
		{ type: "session", version: 3, id, timestamp, cwd },
		{ type: "session_init", id: "start", parentId: null, timestamp, agent: "task", task: "Finished worker" },
		message("a1", "start", 0.125),
		message("a2", "a1", 0.375),
	]
		.map(record => JSON.stringify(record))
		.join("\n")}\n`;
}

/** Write `count` finished worker transcripts into `rootFile`'s artifacts directory; their sizes by path. */
async function writeWorkers(rootFile: string, cwd: string, count: number, pad: number): Promise<Map<string, number>> {
	const timestamp = new Date().toISOString();
	const sizes = new Map<string, number>();
	for (let start = 0; start < count; start += 32) {
		await Promise.all(
			Array.from({ length: Math.min(32, count - start) }, async (_, offset) => {
				const id = `Worker${start + offset}`;
				const file = path.join(rootFile.slice(0, -".jsonl".length), `${id}.jsonl`);
				sizes.set(file, await Bun.write(file, transcript(id, cwd, timestamp, pad)));
			}),
		);
	}
	return sizes;
}

async function writeRoot(cwd: string): Promise<string> {
	const rootFile = path.join(cwd, "main.jsonl");
	const timestamp = new Date().toISOString();
	await Bun.write(rootFile, `${JSON.stringify({ type: "session", version: 3, id: "root", timestamp, cwd })}\n`);
	return rootFile;
}

function nodes(root: NativeNode): NativeNode[] {
	const out: NativeNode[] = [root];
	for (const child of root.c ?? []) if ("k" in child) out.push(...nodes(child));
	return out;
}

function parkedRefs(): number {
	return AgentRegistry.global()
		.list()
		.filter(ref => ref.status === "parked").length;
}

interface Resumed {
	mode: InteractiveMode;
	sessionManager: SessionManager;
	/** Settles once the status line shows the expected subagent tree cost. */
	shown: Promise<void>;
	/** Every subagent tree cost the status line was given, in order. */
	costs: readonly number[];
	/** Settles once the status line is given `cost` from now on. */
	costShown(cost: number): Promise<void>;
	/** The HUD's idle agents segment title (`No agents running · N in this session …`), if the HUD shows one. */
	agentsTitle(): string | undefined;
	close(): Promise<void>;
}

/**
 * Run `body` with a theme, settings, a model and an agent directory of the test's own (where the transcript cost
 * cache lives), given `resume`: a resume of a root as a new process makes it, a fresh registry, session and mode.
 */
async function withResumes(
	cwd: string,
	body: (
		resume: (rootFile: string, storage: FileSessionStorage, expectedCost: number) => Promise<Resumed>,
	) => Promise<void>,
): Promise<void> {
	await initTheme();
	resetSettingsForTest();
	AgentRegistry.resetGlobalForTests();
	await Settings.init({ inMemory: true, cwd });
	const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
	const modelRegistry = new ModelRegistry(auth);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing test model");
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(path.join(cwd, "agent"));
	try {
		await body(async (rootFile, storage, expectedCost) => {
			AgentRegistry.resetGlobalForTests();
			const sessionManager = await SessionManager.open(rootFile, cwd, storage, { suppressBreadcrumb: true });
			const session = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager,
				settings: Settings.isolated(),
				modelRegistry,
			});
			const mode = new InteractiveMode(session, "test");
			mode.ui.requestRender = () => {};
			const shown = Promise.withResolvers<void>();
			const costs: number[] = [];
			const waiters: Array<{ cost: number; resolve(): void }> = [];
			const setCost = mode.statusLine.setSubagentTreeCost.bind(mode.statusLine);
			mode.statusLine.setSubagentTreeCost = cost => {
				costs.push(cost);
				if (cost === expectedCost) shown.resolve();
				for (let index = waiters.length - 1; index >= 0; index--) {
					if (Math.abs(waiters[index].cost - cost) > 1e-9) continue;
					waiters[index].resolve();
					waiters.splice(index, 1);
				}
				return setCost(cost);
			};
			return {
				mode,
				sessionManager,
				shown: shown.promise,
				costs,
				costShown: cost => {
					const { promise, resolve } = Promise.withResolvers<void>();
					waiters.push({ cost, resolve });
					return promise;
				},
				agentsTitle: () => {
					const segment = nodes(mode.describeHudPills()).find(
						node => node.key === "agents" && node.p && Reflect.get(node.p, "role") === "omp.hud.seg",
					);
					const title = segment?.p ? Reflect.get(segment.p, "title") : undefined;
					return typeof title === "string" ? title : undefined;
				},
				close: async () => {
					mode.stop();
					await session.dispose();
				},
			};
		});
	} finally {
		if (originalAgentDir) {
			setAgentDir(originalAgentDir);
		} else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
		auth.close();
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
	}
}

/** The error of the next warning whose message holds `fragment` (by default, a failed persisted-cost walk's). */
function walkFailure(fragment = "cost hydration failed"): { failed: Promise<string>; restore(): void } {
	const failed = Promise.withResolvers<string>();
	const warn = vi.spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
		if (message.includes(fragment)) failed.resolve(String(context?.error));
	});
	return { failed: failed.promise, restore: () => warn.mockRestore() };
}

/** "not shown" once `ms` pass: the bound of a wait for a value that a defect would never show. */
function bound(ms: number): { promise: Promise<string>; clear(): void } {
	const { promise, resolve } = Promise.withResolvers<string>();
	const timer = setTimeout(() => resolve("not shown"), ms);
	return { promise, clear: () => clearTimeout(timer) };
}

/** One assistant reply of `cost` as a transcript line, to append to a worker's transcript as its session would. */
function assistantLine(entryId: string, parentId: string, cost: number): string {
	return `${JSON.stringify({
		type: "message",
		id: entryId,
		parentId,
		timestamp: new Date().toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "more" }],
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: { input: 10, output: 20, totalTokens: 30, cost: { total: cost } },
		},
	})}\n`;
}

/** Record in the root's journal that it spawned Vibe worker `id` (the `good` cli: a task agent) and ran one turn of it. */
async function recordVibeWorker(rootFile: string, cwd: string, id: string): Promise<void> {
	const manager = await SessionManager.open(rootFile, cwd, new FileSessionStorage(), { suppressBreadcrumb: true });
	try {
		const base = {
			version: VIBE_LIFECYCLE_VERSION,
			id,
			ownerId: MAIN_AGENT_ID,
			parentSessionId: manager.getSessionId(),
		};
		manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
			...base,
			action: "spawn",
			cli: "good",
			agent: "task",
			childSessionFile: `${id}.jsonl`,
			createdAt: Date.now(),
		});
		manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base, action: "turn-started", turn: 1 });
		manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base, action: "turn-settled", turn: 1 });
		await manager.flush();
	} finally {
		await manager.close();
	}
}

type VibeKillSession = Parameters<VibeSessionRegistry["kill"]>[0];

/** The root's session as the Vibe runtime's parent: what rehydrate and kill read of an AgentSession. */
function vibeParent(sessionManager: SessionManager): VibeParentSession & VibeKillSession {
	const parent: VibeParentSession = {
		getSessionId: () => sessionManager.getSessionId(),
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		sessionManager,
		settings: Settings.isolated(),
	};
	// kill takes a tool session; of it, it reads only what the parent above holds (no job manager: no turn runs).
	return parent as VibeParentSession & VibeKillSession;
}

/** Replace worker `id`'s parked ref with a live one, as a resume here does: a session whose lifetime bill `cost` gives. */
function resumeWorker(id: string, sessionFile: string, cost: () => number): void {
	const registry = AgentRegistry.global();
	const parked = registry.get(id);
	if (parked) registry.unregister(id, parked);
	registry.register({
		id,
		displayName: id,
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: {
			getSessionStats: () => ({
				tokens: { input: 0, output: 0, cacheWrite: 0 },
				assistantMessages: 0,
				toolCalls: 0,
			}),
			sessionManager: { getUsageStatistics: () => ({ cost: cost(), subagentCost: 0 }) },
			dispose: async () => {},
		},
		sessionFile,
		status: "idle",
	} as never);
}

it("resumes a large subagent tree registering no refs and reading each transcript in full at most once", async () => {
	const transcripts = 2_000;
	const expected = transcripts * TRANSCRIPT_COST;
	using dir = TempDir.createSync("@omp-startup-subagent-cost-");
	const cwd = dir.path();
	const rootFile = await writeRoot(cwd);
	// About 200 KB each.
	const sizes = await writeWorkers(rootFile, cwd, transcripts, 99_000);
	expect(sizes.size).toBe(transcripts);
	const storage = new MeasuredStorage(sizes);
	await withResumes(cwd, async resume => {
		const measure = async () => {
			storage.reset();
			const resumed = await resume(rootFile, storage, expected);
			try {
				resumed.mode.syncRunningSubagentBadge();
				await resumed.shown;
				return {
					bytes: storage.bytes,
					fullReads: storage.fullReads,
					parked: parkedRefs(),
					agents: resumed.agentsTitle(),
				};
			} finally {
				await resumed.close();
			}
		};
		const first = await measure();
		const second = await measure();
		console.log("subagent tree cost resumes", { transcripts, first, second });
		// The first resume reads each transcript once, whole, and registers no parked ref to show a cost.
		expect({ fullReads: first.fullReads, parked: first.parked }).toEqual({ fullReads: transcripts, parked: 0 });
		// A later resume reads no transcript byte: every unchanged transcript's cost is already known.
		expect({ bytes: second.bytes, fullReads: second.fullReads, parked: second.parked }).toEqual({
			bytes: 0,
			fullReads: 0,
			parked: 0,
		});
		// Both keep the HUD's route into the Agent Hub, counting the tree's agents without their refs.
		for (const { agents } of [first, second]) expect(agents).toStartWith("No agents running · 2000 in this session");
	});
}, 120_000);

it("shows a compacted root's subagent tree cost and agents on resume, without restoring the roster", async () => {
	using dir = TempDir.createSync("@omp-startup-subagent-cost-compacted-");
	const cwd = dir.path();
	const undo = deterministic();
	let rootFile: string;
	try {
		({ file: rootFile } = await generateEveryKindSession(cwd));
	} finally {
		undo();
	}
	await writeWorkers(rootFile, cwd, 4, 10);
	await withResumes(cwd, async resume => {
		const failure = walkFailure();
		const resumed = await resume(rootFile, new FileSessionStorage(), 4 * TRANSCRIPT_COST);
		try {
			// The root opens from its newest compaction: the entries before its cut are not loaded.
			expect(resumed.sessionManager.isHistoryLoaded()).toBe(false);
			resumed.mode.syncRunningSubagentBadge();
			const outcome = await Promise.race([
				resumed.shown.then(() => "shown"),
				failure.failed.then(error => `walk failed: ${error}`),
			]);
			expect(outcome).toBe("shown");
			// The HUD keeps its route into the Agent Hub, counting the tree's four agents, with no ref registered.
			expect(resumed.agentsTitle()).toStartWith("No agents running · 4 in this session");
			expect(parkedRefs()).toBe(0);
		} finally {
			failure.restore();
			await resumed.close();
		}
	});
}, 60_000);

it("walks the tree again on a later sync after a walk fails", async () => {
	using dir = TempDir.createSync("@omp-startup-subagent-cost-retry-");
	const cwd = dir.path();
	const rootFile = await writeRoot(cwd);
	await writeWorkers(rootFile, cwd, 4, 10);
	const artifacts = rootFile.slice(0, -".jsonl".length);
	/** Fails its first listing of the root's artifacts directory, as an I/O fault would. */
	class FaultyListingStorage extends FileSessionStorage {
		faults = 1;
		override listFilesSync(listed: string, pattern: string): string[] {
			if (listed === artifacts && this.faults > 0) {
				this.faults--;
				throw Object.assign(new Error("EIO: injected listing fault"), { code: "EIO" });
			}
			return super.listFilesSync(listed, pattern);
		}
	}
	await withResumes(cwd, async resume => {
		const failure = walkFailure();
		const resumed = await resume(rootFile, new FaultyListingStorage(), 4 * TRANSCRIPT_COST);
		try {
			resumed.mode.syncRunningSubagentBadge();
			expect(await failure.failed).toContain("injected listing fault");
			resumed.mode.syncRunningSubagentBadge();
			// A tracker kept after its failed walk never walks again, and no event says so: only a bounded wait can
			// tell, and it is cleared as soon as the cost shows.
			const wait = bound(10_000);
			const outcome = await Promise.race([resumed.shown.then(() => "shown"), wait.promise]);
			wait.clear();
			expect(outcome).toBe("shown");
		} finally {
			failure.restore();
			await resumed.close();
		}
	});
}, 60_000);

it("reads a failed transcript again at a badge sync after its retry time", async () => {
	using dir = TempDir.createSync("@omp-startup-subagent-cost-read-retry-");
	const cwd = dir.path();
	const rootFile = await writeRoot(cwd);
	await writeWorkers(rootFile, cwd, 4, 10);
	const failing = path.join(rootFile.slice(0, -".jsonl".length), "Worker2.jsonl");
	/** Fails the first stored read of one transcript, as an I/O fault past the storage's own retries would. */
	class FaultyReadStorage extends FileSessionStorage {
		faults = 1;
		fault(file: string): void {
			if (file !== failing || this.faults === 0) return;
			this.faults--;
			throw Object.assign(new Error("EIO: injected read fault"), { code: "EIO" });
		}
		override async readBytesRange(file: string, start: number, bytes: number): Promise<Uint8Array> {
			this.fault(file);
			return super.readBytesRange(file, start, bytes);
		}
		override async *readChunks(
			file: string,
			from = 0,
			view?: "stored",
			maxBytes?: number,
		): AsyncGenerator<Uint8Array> {
			if (view) this.fault(file);
			yield* view ? super.readChunks(file, from, view, maxBytes) : super.readChunks(file, from);
		}
	}
	await withResumes(cwd, async resume => {
		const failure = walkFailure("cost read failed");
		const resumed = await resume(rootFile, new FaultyReadStorage(), 4 * TRANSCRIPT_COST);
		try {
			resumed.mode.syncRunningSubagentBadge();
			expect(await failure.failed).toContain("injected read fault");
			// A badge sync a second and more later: past the failed read's retry time.
			setSystemTime(new Date(Date.now() + 1100));
			try {
				resumed.mode.syncRunningSubagentBadge();
			} finally {
				setSystemTime();
			}
			// A read skipped for good is never tried again, and no event says so: only a bounded wait can tell.
			const wait = bound(10_000);
			const outcome = await Promise.race([resumed.shown.then(() => "shown"), wait.promise]);
			wait.clear();
			expect(outcome).toBe("shown");
		} finally {
			failure.restore();
			await resumed.close();
		}
	});
}, 60_000);

it("counts a header-only journal as an agent only once a kill's tombstone lies beside it", async () => {
	using dir = TempDir.createSync("@omp-startup-subagent-cost-stub-");
	const cwd = dir.path();
	const rootFile = await writeRoot(cwd);
	await writeWorkers(rootFile, cwd, 1, 10);
	// An interrupted spawn's stub: the header SessionManager.open writes before the spawn claims the agent.
	const stub = path.join(rootFile.slice(0, -".jsonl".length), "Stub.jsonl");
	await Bun.write(
		stub,
		`${JSON.stringify({ type: "session", version: 3, id: "stub", timestamp: new Date().toISOString(), cwd })}\n`,
	);
	await withResumes(cwd, async resume => {
		const resumed = await resume(rootFile, new FileSessionStorage(), TRANSCRIPT_COST);
		try {
			resumed.mode.syncRunningSubagentBadge();
			await resumed.shown;
			// The Agent Hub's roster lists the finished worker, not the stub.
			expect(resumed.agentsTitle()).toStartWith("No agents running · 1 in this session");
			await Bun.write(`${stub}.tombstone`, "{}");
			resumed.mode.syncRunningSubagentBadge();
			expect(resumed.agentsTitle()).toStartWith("No agents running · 2 in this session");
		} finally {
			await resumed.close();
		}
	});
}, 60_000);

it("bills a transcript once when a ref bills it and the cost cache holds its cost too", async () => {
	using dir = TempDir.createSync("@omp-startup-subagent-cost-billed-");
	const cwd = dir.path();
	const rootFile = await writeRoot(cwd);
	const sizes = await writeWorkers(rootFile, cwd, 1, 10);
	const [worker] = sizes.keys();
	const runs: Promise<void>[] = [];
	const run = PersistedSubagentCosts.prototype.run;
	const spy = vi
		.spyOn(PersistedSubagentCosts.prototype, "run")
		.mockImplementation(function (this: PersistedSubagentCosts) {
			const running = run.call(this);
			runs.push(running);
			return running;
		});
	try {
		await withResumes(cwd, async resume => {
			// The first resume caches the worker's cost.
			const first = await resume(rootFile, new FileSessionStorage(), TRANSCRIPT_COST);
			try {
				first.mode.syncRunningSubagentBadge();
				await first.shown;
			} finally {
				await first.close();
			}
			const second = await resume(rootFile, new FileSessionStorage(), TRANSCRIPT_COST);
			try {
				// The ref the Agent Hub's history hydration leaves: its metrics and direct cost bill the transcript.
				AgentRegistry.global().register({
					id: "Worker0",
					displayName: "Worker0",
					kind: "sub",
					parentId: MAIN_AGENT_ID,
					session: null,
					sessionFile: worker,
					status: "parked",
					history: {
						rootSessionId: "root",
						directCost: TRANSCRIPT_COST,
						metrics: {
							tokens: 60,
							requests: 2,
							tools: 0,
							cost: TRANSCRIPT_COST,
							durationMs: 0,
							durationKind: "span",
						},
					},
				} as never);
				second.mode.syncRunningSubagentBadge();
				await second.shown;
				// The walk takes the cached cost: once it has, a sync shows the cost once still.
				await Promise.all(runs);
				second.mode.syncRunningSubagentBadge();
				expect(second.costs.at(-1)).toBe(TRANSCRIPT_COST);
				expect(Math.max(...second.costs)).toBe(TRANSCRIPT_COST);
			} finally {
				await second.close();
			}
		});
	} finally {
		spy.mockRestore();
	}
}, 60_000);

it("keeps a killed resumed Vibe worker's spend on the status line", async () => {
	using dir = TempDir.createSync("@omp-startup-subagent-cost-vibe-");
	const cwd = dir.path();
	const rootFile = await writeRoot(cwd);
	const worker = path.join(rootFile.slice(0, -".jsonl".length), "Vibe0.jsonl");
	await Bun.write(worker, transcript("Vibe0", cwd, new Date().toISOString(), 10));
	await recordVibeWorker(rootFile, cwd, "Vibe0");
	VibeSessionRegistry.resetGlobalForTests();
	try {
		await withResumes(cwd, async resume => {
			const resumed = await resume(rootFile, new FileSessionStorage(), TRANSCRIPT_COST);
			try {
				const vibe = VibeSessionRegistry.global();
				const parent = vibeParent(resumed.sessionManager);
				// Vibe's rehydration registers the resumable worker's parked ref, which bills nothing.
				expect(await vibe.rehydrate(parent)).toBe(1);
				resumed.mode.syncRunningSubagentBadge();
				await resumed.shown;
				// Resumed here, it spends 1 more, which its transcript records; its live bill reads 1.25 meanwhile.
				resumeWorker("Vibe0", worker, () => 1.25);
				await fs.appendFile(worker, assistantLine("a3", "a2", 1));
				// The kill releases the live ref and registers a fresh terminal one with no cost of its own.
				await vibe.kill(parent, "Vibe0");
				expect(AgentRegistry.global().get("Vibe0")).toMatchObject({ status: "aborted", session: null });
				resumed.mode.syncRunningSubagentBadge();
				// The transcript's cost from before the resume would stand for good, and no event says so: a bounded wait.
				const wait = bound(10_000);
				const outcome = await Promise.race([resumed.costShown(1.5).then(() => "shown"), wait.promise]);
				wait.clear();
				expect(outcome).toBe("shown");
			} finally {
				await resumed.close();
			}
		});
	} finally {
		VibeSessionRegistry.resetGlobalForTests();
	}
}, 60_000);

/**
 * A tracker and the badge's sum over the global registry for a root with one resumable Vibe worker `Vibe0` (its
 * transcript 0.5), the worker's parked ref registered by Vibe's rehydration, inside `withResumes`' settings.
 */
async function withVibeTracker(
	body: (fixture: {
		worker: string;
		storage: SessionStorage;
		cache: SubagentCostCache;
		costs: PersistedSubagentCosts;
		total(): number;
		kill(): Promise<void>;
	}) => Promise<void>,
): Promise<void> {
	using dir = TempDir.createSync("@omp-startup-subagent-cost-vibe-tracker-");
	const cwd = dir.path();
	const rootFile = await writeRoot(cwd);
	const worker = path.join(rootFile.slice(0, -".jsonl".length), "Vibe0.jsonl");
	await Bun.write(worker, transcript("Vibe0", cwd, new Date().toISOString(), 10));
	await recordVibeWorker(rootFile, cwd, "Vibe0");
	await withResumes(cwd, async () => {
		VibeSessionRegistry.resetGlobalForTests();
		const storage = new FileSessionStorage();
		const sessionManager = await SessionManager.open(rootFile, cwd, storage, { suppressBreadcrumb: true });
		const cache = SubagentCostCache.open(path.join(cwd, "costs.db"));
		const costs = new PersistedSubagentCosts(rootFile, {
			storage,
			shouldContinue: () => true,
			onChange: () => {},
			registry: AgentRegistry.global(),
			cache,
			pause: async () => {},
		});
		try {
			const vibe = VibeSessionRegistry.global();
			const parent = vibeParent(sessionManager);
			expect(await vibe.rehydrate(parent)).toBe(1);
			await costs.run();
			const observers = new SessionObserverRegistry();
			const sessionCosts = new WeakMap<object, AgentCostSnapshot>();
			const total = (): number => {
				const refs = AgentRegistry.global().list();
				const billedSessionFiles = new Map<string, number>();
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
			expect(total()).toBeCloseTo(TRANSCRIPT_COST, 10);
			await body({ worker, storage, cache, costs, total, kill: () => vibe.kill(parent, "Vibe0").then(() => {}) });
		} finally {
			costs.stop();
			cache.close();
			await sessionManager.close();
			VibeSessionRegistry.resetGlobalForTests();
		}
	});
}

it("reads a killed Vibe worker's transcript again even when no badge sync saw it live, and caches its cost", async () => {
	await withVibeTracker(async ({ worker, storage, cache, costs, total, kill }) => {
		// Resumed, spending 1 more, and killed, with no badge sync in between: no sample of its live bill exists.
		resumeWorker("Vibe0", worker, () => 1.5);
		await fs.appendFile(worker, assistantLine("a3", "a2", 1));
		await kill();
		// The badge sync after the kill finds the transcript its live session wrote unbilled, and reads it again.
		total();
		await costs.whenIdle();
		expect(total()).toBeCloseTo(1.5, 10);
		expect(cache.get(worker)).toEqual({
			stamp: transcriptStamp(worker, storage)!,
			cost: expect.closeTo(1.5, 10),
			headerOnly: false,
		});
	});
}, 60_000);

it("shows a killed Vibe worker's last live bill until its transcript is read again, and no older bill", async () => {
	await withVibeTracker(async ({ worker, costs, total, kill }) => {
		resumeWorker("Vibe0", worker, () => 1.25);
		await fs.appendFile(worker, assistantLine("a3", "a2", 1));
		// A badge sync samples the live bill.
		expect(total()).toBeCloseTo(1.25, 10);
		// It spends 0.25 more after the last sample, and is killed.
		await fs.appendFile(worker, assistantLine("a4", "a3", 0.25));
		await kill();
		expect(total()).toBeCloseTo(1.25, 10);
		await costs.whenIdle();
		expect(total()).toBeCloseTo(1.75, 10);
		// Resumed and killed again with no badge sync between: the cost read last stands in, not the first live bill.
		resumeWorker("Vibe0", worker, () => 2);
		await fs.appendFile(worker, assistantLine("a5", "a4", 0.25));
		await kill();
		expect(total()).toBeCloseTo(1.75, 10);
		await costs.whenIdle();
		expect(total()).toBeCloseTo(2, 10);
	});
}, 60_000);
