/**
 * A live subagent (EmptyFinal2, 2026-12-30) stopped after a turn: its maintenance flushed the
 * session, and the flush waited for its session store to go idle. Its store was SQL: one
 * IndexedSessionStorage that every in-process session writes through, so another session's write
 * is in flight at almost every moment.
 *
 * On this line the flush a turn reaches is the per-turn pass that drops tool results their tool
 * flagged useless (`compaction.dropUseless`): it appends a shake-delta record
 * (`SessionManager.appendShakeDelta`), which flushes the session before and after it appends. These
 * cases drive that pass through a real AgentSession turn on an IndexedSessionStorage, and keep another
 * session's write in flight (held, or eight sessions taking short writes in turn, so the store never
 * goes idle) while the turn ends. A hang fails the case at its step deadline instead of blocking the run.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Other in-process sessions' transcripts, in the same store as the session under test. */
const PEER_PREFIX = "/sessions/peer-";
const PEER_SESSIONS = 8;
/** How long a step may take before the case calls it held. */
const STEP_MS = 3_000;

function usage(input: number) {
	return {
		input,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | "held"> {
	const timer = Promise.withResolvers<"held">();
	const handle = setTimeout(() => timer.resolve("held"), ms);
	try {
		return await Promise.race([promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

/**
 * An in-memory store backend whose writes to a peer session's path wait: until `release()` when
 * `hold` is set, or `delayMs` when it is not. Writes to every other path land at once.
 */
class PeerWriteBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	hold = false;
	delayMs = 0;
	peerWritesStarted = 0;
	peerWritesSettled = 0;
	#held = Promise.withResolvers<void>();

	release(): void {
		this.hold = false;
		this.#held.resolve();
	}

	async #peerWait(target: string): Promise<void> {
		if (!target.startsWith(PEER_PREFIX)) return;
		this.peerWritesStarted++;
		try {
			if (this.hold) await this.#held.promise;
			else if (this.delayMs > 0) await Bun.sleep(this.delayMs);
		} finally {
			this.peerWritesSettled++;
		}
	}

	async init(): Promise<void> {}
	async loadIndex(): Promise<[]> {
		return [];
	}
	async readFull(target: string): Promise<string | null> {
		return this.files.get(target) ?? null;
	}
	async readSlices(target: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const body = Buffer.from(this.files.get(target) ?? "", "utf8");
		const tail = suffixBytes > 0 ? body.subarray(Math.max(0, body.length - suffixBytes)) : Buffer.alloc(0);
		return [body.subarray(0, prefixBytes).toString("utf8"), tail.toString("utf8")];
	}
	async writeFull(target: string, content: string, _mtimeMs: number, _title?: unknown, expectedSize?: number | null) {
		await this.#peerWait(target);
		const current = this.files.get(target);
		const actualSize = current === undefined ? null : Buffer.byteLength(current, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(target, expectedSize, actualSize);
		}
		this.files.set(target, content);
	}
	async append(target: string, line: string): Promise<void> {
		await this.#peerWait(target);
		this.files.set(target, (this.files.get(target) ?? "") + line);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(target: string): Promise<void> {
		this.files.set(target, "");
	}
	async remove(paths: string[]): Promise<void> {
		for (const target of paths) this.files.delete(target);
	}
	async move(src: string, dst: string): Promise<void> {
		const body = this.files.get(src);
		if (body === undefined) throw new Error(`missing ${src}`);
		this.files.delete(src);
		this.files.set(dst, body);
	}
}

type PeerMode = "none" | "held" | "busy";

describe("AgentSession drops a useless tool result after a turn on a shared indexed store", () => {
	let tempDir: TempDir;
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-turn-prune-store-drain-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-turn-prune-store-drain-");
		cleanups.length = 0;
	});

	afterEach(async () => {
		for (const cleanup of cleanups.reverse()) await cleanup();
		cleanups.length = 0;
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	async function runTurn(peer: PeerMode, options: { useless: boolean; abort?: boolean }) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist");

		const backend = new PeerWriteBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const sessionManager = SessionManager.create(tempDir.path(), "/sessions", storage);
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a session file");
		// Which awaits are open while the turn is held: each wrapped call from its start until it settles.
		const open = new Map<number, string>();
		let nextCall = 0;
		const track = <T>(name: string, call: () => Promise<T>): Promise<T> => {
			const id = nextCall++;
			open.set(id, name);
			return call().finally(() => open.delete(id));
		};
		const appendShakeDelta = sessionManager.appendShakeDelta.bind(sessionManager);
		const shakeDeltas = vi
			.spyOn(sessionManager, "appendShakeDelta")
			.mockImplementation((...args) => track("SessionManager.appendShakeDelta", () => appendShakeDelta(...args)));
		const flush = sessionManager.flush.bind(sessionManager);
		const flushes = vi.spyOn(sessionManager, "flush").mockImplementation(() => track("SessionManager.flush", flush));
		const drain = storage.drain.bind(storage);
		const drains = vi
			.spyOn(storage, "drain")
			.mockImplementation((...args) => track("IndexedSessionStorage.drain", () => drain(...args)));

		// Another in-process session's write, started while this session's tool runs: the turn ends,
		// and its maintenance flushes, while that write is still in flight.
		// Real timers on purpose: the busy peers stand for other sessions writing on the platform
		// clock, and the store's drain has to see their writes arrive over time.
		let busyTimer: Timer | undefined;
		let peerWrites = 0;
		const startPeer = () => {
			if (peer === "none") return;
			const write = () => {
				const n = peerWrites++;
				storage.writeTextSync(`${PEER_PREFIX}${n % PEER_SESSIONS}.jsonl`, `{"type":"session","n":${n}}\n`);
			};
			if (peer === "held") {
				backend.hold = true;
				write();
				return;
			}
			// Eight sessions, each landing a 20 ms write every 40 ms: no session's writes queue up,
			// yet some write is in flight at every moment.
			backend.delayMs = 20;
			write();
			busyTimer = setInterval(write, 5);
		};
		const stopPeer = () => {
			clearInterval(busyTimer);
			backend.release();
		};
		cleanups.push(stopPeer);

		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Mock search tool",
			parameters: type({}),
			execute: async () => {
				startPeer();
				// A large result its tool flags useless (nothing found): the turn's maintenance drops it.
				return {
					content: [{ type: "text" as const, text: "no match in this file\n".repeat(400) }],
					...(options.useless ? { useless: true } : {}),
				};
			},
		};

		// Call 0 asks for the tool; call 1 answers and ends the turn. Call 2 answers a later prompt.
		const providerCalls: number[] = [];
		let call = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [tool], messages: [] },
			convertToLlm,
			streamFn: () => {
				const index = call++;
				providerCalls.push(index);
				const stream = new AssistantMessageEventStream();
				const base = {
					role: "assistant" as const,
					api: "anthropic-messages" as const,
					provider: "anthropic" as const,
					model: "claude-sonnet-4-5",
					timestamp: Date.now(),
				};
				const message =
					index === 0
						? {
								...base,
								content: [{ type: "toolCall" as const, id: `tc-${index}`, name: tool.name, arguments: {} }],
								usage: usage(1_000),
								stopReason: "toolUse" as const,
							}
						: {
								...base,
								content: [{ type: "text" as const, text: `answer ${index}` }],
								usage: usage(1_000),
								stopReason: "stop" as const,
							};
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: message.stopReason, message });
				});
				return stream;
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"compaction.dropUseless": true,
			"compaction.supersedeReads": false,
			"contextPromotion.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map([[tool.name, tool]]),
		});
		cleanups.push(async () => {
			stopPeer();
			await within(session.dispose(), STEP_MS);
		});

		// 1. A turn calls the tool (which starts the other session's write), answers, and ends; its
		// maintenance drops the useless result and flushes the session.
		const turn = session.prompt("search for it");
		const turnSettled = await within(
			turn.then(() => "settled" as const),
			STEP_MS,
		);
		const duringTurn = {
			shakeDeltas: shakeDeltas.mock.calls.length,
			flushes: flushes.mock.calls.length,
			drains: drains.mock.calls.map(args => args[0] ?? "(whole store)"),
			peerWritesInFlight: backend.peerWritesStarted - backend.peerWritesSettled,
			openAwaits: [...open.values()],
		};

		// An abort while another session's write is still in flight: it returns, and the prompt settles.
		let abort: { afterAbort: string; abortReturned: string } | undefined;
		if (options.abort) {
			const aborting = session.abort();
			const afterAbort = await within(
				turn.then(() => "prompt settled" as const),
				STEP_MS,
			);
			const abortReturned = await within(
				aborting.then(() => "abort returned" as const),
				STEP_MS,
			);
			abort = { afterAbort, abortReturned };
		}

		// 2. A later prompt starts a turn once the first is done.
		const laterPrompt =
			turnSettled === "settled" && !options.abort
				? await within(
						session.prompt("later prompt").then(() => "settled" as const),
						STEP_MS,
					)
				: options.abort
					? "not tried: aborted"
					: "not tried: the first turn is still held";

		// Causality: with the peer let go, a held turn goes on.
		stopPeer();
		const afterPeerSettled = await within(
			turn.then(() => "settled" as const),
			STEP_MS,
		);

		return {
			outcome: { turnSettled, laterPrompt },
			abort,
			duringTurn,
			peer: { writesStarted: backend.peerWritesStarted, turnAfterPeerLetGo: afterPeerSettled },
			providerCalls,
			sessionFile,
			shakeDeltaOnDisk: (backend.files.get(sessionFile) ?? "").includes("shake-delta"),
		};
	}

	const expected = { turnSettled: "settled", laterPrompt: "settled" } as const;

	it("control: with no other session writing, the turn ends after it drops the useless result", async () => {
		const result = await runTurn("none", { useless: true });
		console.log("control, useless result, no peer:", JSON.stringify(result));
		expect(result.outcome).toEqual(expected);
		expect(result.duringTurn.shakeDeltas).toBe(1);
		expect(result.shakeDeltaOnDisk).toBe(true);
	}, 60_000);

	it("control: a result nothing drops writes no shake delta, so a held peer write does not hold the turn", async () => {
		const result = await runTurn("held", { useless: false });
		console.log("control, kept result, held peer:", JSON.stringify(result));
		expect(result.outcome).toEqual(expected);
		expect(result.duringTurn.shakeDeltas).toBe(0);
		expect(result.duringTurn.peerWritesInFlight).toBe(1);
	}, 60_000);

	it("ends the turn while another session's write to the shared store is still in flight", async () => {
		const result = await runTurn("held", { useless: true });
		console.log("useless result, held peer:", JSON.stringify(result));
		expect(result.duringTurn.shakeDeltas).toBe(1);
		expect(result.outcome).toEqual(expected);
		expect(result.shakeDeltaOnDisk).toBe(true);
	}, 60_000);

	it("ends the turn while other sessions keep the shared store busy with short writes", async () => {
		const result = await runTurn("busy", { useless: true });
		console.log("useless result, busy peers:", JSON.stringify(result));
		expect(result.duringTurn.shakeDeltas).toBe(1);
		expect(result.outcome).toEqual(expected);
		expect(result.shakeDeltaOnDisk).toBe(true);
	}, 60_000);

	/**
	 * The (c) rows of the 2026-12-30 Lead2 stall (subagent session 01a2c659): its run's continuation sat 24 minutes
	 * in the store-wide drain while another session's write was in flight. On the release line the continuation is a
	 * run the model-call cooldown guard holds mid-run, which drops the refused turn durably and flushes. This line has
	 * no cooldown guard (a cooled route is read only by a fallback walk), so its continuation that flushes is the
	 * turn's end-of-run maintenance above: a useless result dropped, then `appendShakeDelta` -> `flush` -> `drain`.
	 */
	describe("(c) a run's continuation on an indexed store that other sessions write to", () => {
		it("(c) red: goes on at once while another session's write stays in flight", async () => {
			// If this regresses, the continuation's flush waits until the other session's write settles.
			const result = await runTurn("held", { useless: true });
			console.log("C-HELD", JSON.stringify({ outcome: result.outcome, duringTurn: result.duringTurn }));
			console.log("C-RELEASED", JSON.stringify(result.peer));
			expect(result.duringTurn.shakeDeltas).toBe(1);
			expect(result.duringTurn.openAwaits).toEqual([]);
			expect(result.outcome).toEqual(expected);
		}, 60_000);

		it("(c) red: an abort returns, and the prompt settles, while another session's write stays in flight", async () => {
			// If this regresses, an abort neither frees the run nor returns until the other session's write settles.
			const result = await runTurn("held", { useless: true, abort: true });
			console.log(
				"C-ABORT",
				JSON.stringify({ abort: result.abort, duringTurn: result.duringTurn, peer: result.peer }),
			);
			expect(result.duringTurn.peerWritesInFlight).toBe(1);
			expect(result.abort).toEqual({ afterAbort: "prompt settled", abortReturned: "abort returned" });
		}, 60_000);

		it("(c) control: with no other write in flight the run goes on at once", async () => {
			const result = await runTurn("none", { useless: true });
			console.log("C-CONTROL", JSON.stringify({ outcome: result.outcome, duringTurn: result.duringTurn }));
			expect(result.duringTurn.shakeDeltas).toBe(1);
			expect(result.outcome).toEqual(expected);
		}, 60_000);
	});
});
