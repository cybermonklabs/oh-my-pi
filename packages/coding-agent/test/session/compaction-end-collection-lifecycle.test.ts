/**
 * A compaction that appended its entry asks for one full collection (`Bun.gc(true)`) after its end event, and only
 * after the code awaiting `session.compact()` has resumed, so the collection's pause is not part of that wait. It asks
 * also when the end reports an error after the entry landed; a compaction that wrote no entry asks for none. The
 * session runs on the in-memory manager, whose flush returns at once.
 */
import { describe, expect, it, vi } from "bun:test";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import {
	assistantMessage,
	compactionResult,
	inlineExtensionRunner,
	useSessionHarness,
	userMessage,
} from "../helpers/agent-session-8";

describe("the collection after a compaction ends", () => {
	const harness = useSessionHarness();

	/** A two-turn session whose compaction hook answers "compacted", or vetoes. */
	async function createSession(hook: "pass" | "veto" = "pass") {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network access is forbidden"));
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const usage = { ...assistantMessage().usage, input: 1_000, output: 100, totalTokens: 1_100 };
		sessionManager.appendMessage(userMessage("first turn"));
		sessionManager.appendMessage(assistantMessage("first answer", { usage }));
		sessionManager.appendMessage(userMessage("second turn"));
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("session_before_compact", async event => {
				if (hook === "veto") return { cancel: true };
				return { compaction: compactionResult(event.preparation) };
			});
		});
		const { session } = harness.create({
			sessionManager,
			settings: { "compaction.keepRecentTokens": 1 },
			agent: { convertToLlm },
			config: { extensionRunner, builtInToolNames: [] },
		});
		return session;
	}

	/** Records each `Bun.gc` call in `order`, the full ones as "collect", without collecting. */
	function watchCollections(order: string[]): Promise<void> {
		const requested = Promise.withResolvers<void>();
		vi.spyOn(Bun, "gc").mockImplementation((force?: boolean) => {
			order.push(force ? "collect" : "eden");
			if (force) requested.resolve();
		});
		return requested.promise;
	}

	// If this regresses, the collection's pause (hundreds of ms on a long session) runs before the code awaiting the
	// compaction resumes: the person waits for it before the compaction's end shows.
	it("collects after the code awaiting the compaction has resumed", async () => {
		const session = await createSession();
		const order: string[] = [];
		const requested = watchCollections(order);
		await session.compact();
		order.push("resumed");
		await withTimeout(requested, 2_000, "The compaction asked for no collection");
		expect(order.filter(step => step !== "eden")).toEqual(["resumed", "collect"]);
	});

	// If this regresses, a compaction whose entry and resume record landed but whose bookkeeping afterwards failed
	// leaves the record's garbage in memory until the engine's next full collection.
	it("collects after a compaction whose end reports an error after its entry landed", async () => {
		const session = await createSession();
		vi.spyOn(session.agent, "replaceMessages").mockImplementationOnce(() => {
			throw new Error("post-append bookkeeping failed");
		});
		const order: string[] = [];
		const requested = watchCollections(order);
		await expect(session.compact()).rejects.toThrow("post-append bookkeeping failed");
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		await withTimeout(requested, 2_000, "The committed compaction asked for no collection");
		expect(order).toContain("collect");
	});

	// If this regresses, every compaction that writes nothing (a veto, nothing to compact) pauses the session for a
	// full collection it has no garbage for.
	it("asks for no collection after a compaction that wrote no entry", async () => {
		const session = await createSession("veto");
		const order: string[] = [];
		watchCollections(order);
		await expect(session.compact()).rejects.toThrow();
		// A collection the end asked for would be queued once the session flushed, as an event-loop task.
		await session.sessionManager.flush();
		for (let turn = 0; turn < 2; turn++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		expect(order).not.toContain("collect");
	});
});
