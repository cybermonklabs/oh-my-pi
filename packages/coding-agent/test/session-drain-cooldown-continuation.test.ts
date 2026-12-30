/**
 * A run the cooldown guard holds mid-run goes on on the next route of its chain at once, on an indexed session store
 * that other sessions of the process write to. The continuation drops the refused turn durably
 * (`SessionManager.discardEntryDurably` -> `flush`), and on 2026-12-30 that flush waited in the store-wide drain until
 * another session's write settled: subagent Lead2 (session 01a2c659) sat 24 minutes between its held request at
 * 11:14:55Z and its continuation at 11:38:57Z, which came out in the same millisecond as twelve other held sessions'.
 * A flush now waits only for its own session's writes.
 *
 * Every request goes through pi-ai's `streamSimple` (`useRouteRows`), so the process's model-call guards see it.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "./helpers/memory-session-backend";
import { OK, OPUS_ROUTE, routesOf, SOL_ROUTE, turn, useRouteRows } from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "session-drain-cooldown-continuation" });

const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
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

/** A tool that runs `during` while the session's run is between its requests. */
function noteTool(during: () => Promise<void> | void): AgentTool {
	return {
		name: "note",
		label: "Note",
		description: "Records a note",
		parameters: type({}),
		execute: async () => {
			await during();
			return { content: [{ type: "text", text: "NOTED" }] };
		},
	};
}

/** First request: a call to `note`; each later request: `OK`. */
function toolThenOk(): (model: Model, attempt: number, context: { messages: readonly unknown[] }) => MockResponse {
	let served = 0;
	return () =>
		served++ === 0 ? { content: [{ type: "toolCall", id: "call-note-1", name: "note", arguments: {} }] } : OK;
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

describe("a run the cooldown guard holds mid-run, on an indexed store other sessions write to", () => {
	/** Cools Sol as another session's rate limit would, while this session's run is between its requests. */
	const coolSol = () => {
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + 5 * 60_000, `error: ${RATE_LIMIT}`);
	};

	async function indexedSession(backend: PeerWriteBackend) {
		const dir = TempDir.createSync("@pi-session-drain-cooldown-");
		rows.onCleanup(() => dir.removeSync());
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const sessionManager = SessionManager.create(dir.path(), "/sessions", storage);
		return { storage, sessionManager };
	}

	/** A session on Sol whose tool call writes another session's transcript, held in flight, and cools Sol. */
	async function heldPeerSession() {
		const backend = new PeerWriteBackend();
		const { storage, sessionManager } = await indexedSession(backend);
		rows.onCleanup(() => backend.release());
		const live = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			sessionManager,
			tools: [
				noteTool(() => {
					backend.hold = true;
					storage.writeTextSync(PEER_PATH, '{"type":"session","peer":true}\n');
					coolSol();
				}),
			],
			answer: toolThenOk(),
		});
		return { backend, live };
	}

	it("goes on on Opus at once while another session's write stays in flight", async () => {
		// If this regresses, the continuation's durable discard waits until the other session's write settles.
		const { backend, live } = await heldPeerSession();
		const running = turn(live.live, "Take a note");
		const settled = await within(running, STEP_MS);
		const atHold = { requests: routesOf(live.requests), calls: [...live.calls] };
		backend.release();
		const released = await within(running, STEP_MS);
		// The schedule asks for the same requests either way, Sol and then Opus, once each; only when Opus is asked
		// differs: at once here, and behind a store-wide drain only after the other session's write settled.
		expect({
			wentOnWhileHeld: settled !== "held",
			atHold,
			afterRelease: { settled: released !== "held", requests: routesOf(live.requests) },
		}).toEqual({
			wentOnWhileHeld: true,
			atHold: { requests: [SOL_ROUTE, OPUS_ROUTE], calls: [SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE] },
			afterRelease: { settled: true, requests: [SOL_ROUTE, OPUS_ROUTE] },
		});
	}, 30_000);

	it("an abort returns, and the prompt settles, while another session's write stays in flight", async () => {
		// If this regresses, an abort neither frees the run nor returns until the other session's write settles.
		const { backend, live } = await heldPeerSession();
		const running = turn(live.live, "Take a note");
		await within(running, STEP_MS);
		const aborting = live.live.abort();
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

	it("control: with no other write in flight the held run goes on on Opus at once", async () => {
		const backend = new PeerWriteBackend();
		const { sessionManager } = await indexedSession(backend);
		const live = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			sessionManager,
			tools: [noteTool(coolSol)],
			answer: toolThenOk(),
		});

		const settled = await within(turn(live.live, "Take a note"), STEP_MS);

		expect(settled).not.toBe("held");
		expect({ requests: routesOf(live.requests), calls: live.calls }).toEqual({
			requests: [SOL_ROUTE, OPUS_ROUTE],
			calls: [SOL_ROUTE, SOL_ROUTE, OPUS_ROUTE],
		});
	}, 30_000);
});
