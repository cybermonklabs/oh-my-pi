import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { withoutDeliveredRecalls } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import * as memoryBackendResolve from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	answer,
	continuesCachedPrompt,
	copiesIn,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

const MEMORIES = "<memories>\nRelevant memories:\n\n- The deploy host is alpha-7.\n</memories>";

/**
 * A memory backend that retries a failed recall at each turn until one succeeds; once one is adopted, the memory
 * instructions of every later prompt build carry it. The first `failures` recalls fail. With `repeats`, every later
 * turn offers the adopted recall again, as a backend that resends a transcript's recall does.
 */
function recallingBackend(failures: number, repeats = false): MemoryBackend {
	let attempts = 0;
	let adopted: string | undefined;
	return {
		id: "hindsight",
		async start() {},
		async buildDeveloperInstructions() {
			return adopted ? `Memory instructions.\n\n${adopted}` : "Memory instructions.";
		},
		async clear() {},
		async enqueue() {},
		async beforeAgentStartPrompt() {
			if ((adopted !== undefined && !repeats) || ++attempts <= failures) return undefined;
			return {
				context: MEMORIES,
				commit: () => {
					adopted = MEMORIES;
					return true;
				},
			};
		},
	};
}

interface ProcessRun {
	requests: MessagesRequest[];
	sessionFile: string;
}

describe("memory recall in a conversation whose prompt is bound", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One process on the session file (a new session without one) with `backend`: sends each prompt or runs each step,
	 * then exits.
	 */
	async function runProcess(
		tempDir: TempDir,
		backend: MemoryBackend,
		steps: Array<string | ((session: AgentSession) => Promise<void>)>,
		sessionFile?: string,
	): Promise<ProcessRun> {
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const { requests, restore: restoreFetch } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const backendSpy = vi.spyOn(memoryBackendResolve, "resolveMemoryBackend").mockResolvedValue(backend);
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			for (const step of steps) await (typeof step === "string" ? session.prompt(step) : step(session));
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { requests, sessionFile: file };
		} finally {
			await session.dispose();
			authStorage.close();
			backendSpy.mockRestore();
			restoreFetch();
		}
	}

	it("sends a recall that first succeeds after a failed one after the newest content, keeping the system blocks", async () => {
		using tempDir = TempDir.createSync("@pi-late-memory-recall-");
		const { requests } = await runProcess(tempDir, recallingBackend(1), ["first", "second", "third"]);
		const [first, second, third] = requests;
		if (!first || !second || !third) throw new Error("Expected three requests");

		expect(withoutCacheControl(first.system)).not.toContain("alpha-7");
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		expect(continuesCachedPrompt(first, second)).toBe(true);
		// The recall rides the second turn's new messages, after its prompt, then stays in the replayed history, once.
		const added = withoutCacheControl(second.messages.slice(first.messages.length));
		expect(added.indexOf("second")).toBeGreaterThanOrEqual(0);
		expect(added.indexOf("alpha-7")).toBeGreaterThan(added.indexOf("second"));
		expect(continuesCachedPrompt(second, third)).toBe(true);
		expect(copiesIn(third.messages, "alpha-7")).toBe(1);
	}, 30_000);

	it("does not deliver again a recall the conversation carries as a hidden message", async () => {
		using tempDir = TempDir.createSync("@pi-late-memory-recall-");
		const { requests } = await runProcess(tempDir, recallingBackend(1, true), ["first", "second", "third"]);
		const [first, second, third] = requests;
		if (!first || !second || !third) throw new Error("Expected three requests");

		expect(copiesIn(second.messages, "alpha-7")).toBe(1);
		expect(continuesCachedPrompt(second, third)).toBe(true);
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(first.system));
		expect(copiesIn(third.messages, "alpha-7")).toBe(1);
	}, 30_000);

	it("keeps a recall the conversation carries as a hidden message out of a later rebuilt system prompt", async () => {
		using tempDir = TempDir.createSync("@pi-late-memory-recall-");
		const { requests } = await runProcess(tempDir, recallingBackend(1), [
			"first",
			"second",
			session => session.forceHeadFold(),
			"third",
		]);
		const [first, second, third] = requests;
		if (!first || !second || !third) throw new Error("Expected three requests");

		expect(copiesIn(second.messages, "alpha-7")).toBe(1);
		expect(withoutCacheControl(third.system)).not.toContain("alpha-7");
		expect(copiesIn(third.messages, "alpha-7")).toBe(1);
	}, 30_000);

	it("keeps a recall a turn delivers as a hidden message out of a prompt rebuilt before the turn is sent", async () => {
		using tempDir = TempDir.createSync("@pi-late-memory-recall-");
		const { requests } = await runProcess(tempDir, recallingBackend(1), [
			"first",
			async session => {
				// The fold lands after the turn's preparation committed the recall, before the turn is sent.
				vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(() =>
					session.forceHeadFold(),
				);
			},
			"second",
		]);
		const [first, second] = requests;
		if (!first || !second) throw new Error("Expected two requests");

		expect(copiesIn(second.system, "alpha-7")).toBe(0);
		expect(copiesIn(second.messages, "alpha-7")).toBe(1);
	}, 30_000);

	it("does not promote a recall the resumed conversation carries as a hidden message at a fold", async () => {
		using tempDir = TempDir.createSync("@pi-late-memory-recall-");
		const live = await runProcess(tempDir, recallingBackend(1), ["first", "second"]);
		const resumed = await runProcess(
			tempDir,
			recallingBackend(0),
			[session => session.forceHeadFold(), "third"],
			live.sessionFile,
		);
		const firstAfter = resumed.requests[0];
		if (!firstAfter) throw new Error("Expected a request after the resume");

		expect(copiesIn(firstAfter.system, "alpha-7")).toBe(0);
		expect(copiesIn(firstAfter.messages, "alpha-7")).toBe(1);
	}, 30_000);

	it("keeps a recall the resumed transcript carries after its content out of the system prompt", async () => {
		using tempDir = TempDir.createSync("@pi-late-memory-recall-");
		const live = await runProcess(tempDir, recallingBackend(1), ["first", "second"]);
		const resumed = await runProcess(tempDir, recallingBackend(0), ["third"], live.sessionFile);

		const lastBefore = live.requests.at(-1);
		const firstAfter = resumed.requests[0];
		if (!lastBefore || !firstAfter) throw new Error("Expected requests before and after the resume");
		expect(withoutCacheControl(firstAfter.system)).not.toContain("alpha-7");
		expect(continuesCachedPrompt(lastBefore, firstAfter)).toBe(true);
		expect(copiesIn(firstAfter.messages, "alpha-7")).toBe(1);
	}, 30_000);

	it("keeps a first-turn recall in the system prompt for the whole conversation", async () => {
		using tempDir = TempDir.createSync("@pi-late-memory-recall-");
		const { requests } = await runProcess(tempDir, recallingBackend(0), ["first", "second"]);
		const [first, second] = requests;
		if (!first || !second) throw new Error("Expected two requests");

		expect(withoutCacheControl(first.system)).toContain("alpha-7");
		expect(withoutCacheControl(first.messages)).not.toContain("alpha-7");
		expect(continuesCachedPrompt(first, second)).toBe(true);
	}, 30_000);

	it("does not send a first-turn recall the system prompt carries again as a hidden message", async () => {
		using tempDir = TempDir.createSync("@pi-late-memory-recall-");
		const { requests } = await runProcess(tempDir, recallingBackend(0, true), ["first", "second"]);
		const [first, second] = requests;
		if (!first || !second) throw new Error("Expected two requests");

		expect(copiesIn(second.system, "alpha-7")).toBe(1);
		expect(copiesIn(second.messages, "alpha-7")).toBe(0);
		expect(continuesCachedPrompt(first, second)).toBe(true);
	}, 30_000);
});

describe("memory instructions without a carried recall", () => {
	it("leaves out a recall only where the backend appends it", () => {
		expect(withoutDeliveredRecalls(`Memory instructions.\n\n${MEMORIES}`, [MEMORIES])).toBe("Memory instructions.");
		expect(withoutDeliveredRecalls(MEMORIES, [MEMORIES])).toBeUndefined();
		const embedded = `  Keep this\n\n${MEMORIES} and this  `;
		expect(withoutDeliveredRecalls(embedded, [MEMORIES])).toBe(embedded);
		expect(withoutDeliveredRecalls(`Memory instructions.\n\n${MEMORIES}`, [])).toBe(
			`Memory instructions.\n\n${MEMORIES}`,
		);
	});
});
