/**
 * A run whose route cools mid-run goes on as it would with no other session writing, on an indexed session store
 * that other sessions of the process write to. On 2026-12-30 a release-line subagent (Lead2, session 01a2c659) sat
 * 24 minutes between a request its cooldown guard held at 11:14:55Z and the continuation at 11:38:57Z: the
 * continuation dropped the refused turn durably (`SessionManager.discardEntryDurably` -> `flush`), and that flush
 * waited in the store-wide drain until another session's write settled. A flush waits only for its own session's
 * writes, so whatever a run does after its route cools, another session's write in flight changes none of it.
 *
 * Requests go through the retry-fallback harness's scripted agent; GPT4O is the route that cools, SONNET its fallback.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemoryBackend } from "./helpers/memory-session-backend";
import { GPT4O, SONNET, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();

const GPT_TO_SONNET = { [GPT4O]: [SONNET] };
const RATE_LIMIT = "429 rate_limit_error: This request would exceed your organization's rate limit";
/** How long a step may take before a row calls it held. */
const STEP_MS = 3_000;
const PEER_PATH = "/sessions/peer-0.jsonl";

/** A failure-only deadline on the real clock: a held step never settles, so no fake clock can end the wait. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "held"> {
	const timer = Promise.withResolvers<"held">();
	const handle = setTimeout(() => timer.resolve("held"), ms);
	try {
		return await Promise.race([promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

/** A memory backend whose writes to {@link PEER_PATH} (another session of the store) wait until `release()`. */
class PeerWriteBackend extends MemoryBackend {
	hold = false;
	#held = Promise.withResolvers<void>();

	release(): void {
		this.hold = false;
		this.#held.resolve();
	}

	async #peerWait(target: string): Promise<void> {
		if (target === PEER_PATH && this.hold) await this.#held.promise;
	}

	override async writeFull(target: string, content: string): Promise<void> {
		await this.#peerWait(target);
		return super.writeFull(target, content);
	}

	override async append(target: string, line: string): Promise<void> {
		await this.#peerWait(target);
		return super.append(target, line);
	}
}

describe("a run whose route cools mid-run, on an indexed store other sessions write to", () => {
	/**
	 * A session on GPT4O over an indexed store. Its first request calls `note`, which runs `during` between the run's
	 * requests and cools GPT4O as another session's rate limit would; each later request answers `OK`.
	 */
	async function coolingRun(during: (storage: IndexedSessionStorage, backend: PeerWriteBackend) => void) {
		const backend = new PeerWriteBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const sessionManager = SessionManager.create(h.tempDir.path(), "/sessions", storage);
		const schema = type({});
		const note: AgentTool<typeof schema> = {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: schema,
			async execute() {
				during(storage, backend);
				h.registry.suppressSelector(GPT4O, Date.now() + 5 * 60_000, { cause: RATE_LIMIT });
				return { content: [{ type: "text", text: "NOTED" }], details: {} };
			},
		};
		let served = 0;
		const run = h.fallback({
			model: GPT4O,
			chains: GPT_TO_SONNET,
			session: { sessionManager, toolRegistry: new Map([[note.name, note as AgentTool]]) },
			agent: { state: { tools: [note] } },
			respond: () =>
				served++ === 0
					? { content: [{ type: "toolCall", id: "call-note-1", name: "note", arguments: {} }] }
					: { content: ["OK"] },
		});
		return { backend, storage, run };
	}

	/** Holds another session's write in flight. */
	const holdPeer = (storage: IndexedSessionStorage, backend: PeerWriteBackend) => {
		backend.hold = true;
		storage.writeTextSync(PEER_PATH, '{"type":"session","peer":true}\n');
	};

	it("goes on at once while another session's write stays in flight, to the routes it takes with none", async () => {
		// If this regresses, the run waits after its route cooled until the other session's write settles.
		const control = await coolingRun(() => {});
		expect(await within(turn(control.run.session, "Take a note"), STEP_MS)).not.toBe("held");
		const routes = [...control.run.requested];
		h.registry.clearSuppressedSelectors();

		const { backend, storage, run } = await coolingRun(holdPeer);
		const drains = vi.spyOn(storage, "drain");
		const running = turn(run.session, "Take a note");
		const settled = await within(running, STEP_MS);
		const atHold = [...run.requested];
		const drainsAtHold = drains.mock.calls.map(([path]) => path ?? "(the whole store)");
		backend.release();
		await within(running, STEP_MS);

		console.log("cooled mid-run:", JSON.stringify({ control: routes, held: atHold, drainsAtHold }));
		expect(settled).not.toBe("held");
		expect(atHold).toEqual(routes);
	}, 30_000);

	it("an abort returns, and the prompt settles, while another session's write stays in flight", async () => {
		// If this regresses, an abort neither frees the run nor returns until the other session's write settles.
		const { backend, run } = await coolingRun(holdPeer);
		const running = turn(run.session, "Take a note");
		await within(running, STEP_MS);
		const aborting = run.session.abort();
		const afterAbort = await within(
			running.then(() => "prompt settled" as const),
			STEP_MS,
		);
		const abortReturned = await within(
			aborting.then(() => "abort returned" as const),
			STEP_MS,
		);
		backend.release();

		expect({ afterAbort, abortReturned }).toEqual({ afterAbort: "prompt settled", abortReturned: "abort returned" });
	}, 30_000);
});
