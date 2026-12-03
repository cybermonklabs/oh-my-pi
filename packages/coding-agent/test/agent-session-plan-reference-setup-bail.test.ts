/**
 * Regression test for issue #4094: "Plan reference is marked sent before prompt
 * delivery, so setup aborts can permanently suppress approved-plan context".
 *
 * After a plan is approved (but before plan mode re-entry), the executor's first
 * prompt injects the approved plan reference (`plan-mode-reference`) via
 * `#buildPlanReferenceMessage`, gated by `#planReferenceSent`. The flag used to
 * flip to `true` at message-construction time — before the prompt survived the
 * async setup steps (generation-bail returns, @-mention reads,
 * `before_agent_start` hooks, pre-prompt compaction) that precede
 * `agent.prompt`. If any of those bailed or threw, the flag stayed `true` with
 * nothing delivered, and the retry short-circuited to `null`, silently dropping
 * the approved plan for the rest of the session.
 *
 * Contract: `#planReferenceSent` tracks recording, not construction or a
 * claim attempt. The next request gets the plan if no earlier run recorded it.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { TextContent } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { sendSessionUserInput } from "../src/extensibility/extensions/send-user-input-handler";
import { resolveLocalUrlToPath } from "../src/internal-urls";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import * as fileMentions from "../src/utils/file-mentions";

type ObservedPromptCall = { messageTexts: string[] };

type Harness = {
	session: AgentSession;
	sessionManager: SessionManager;
	observedCalls: ObservedPromptCall[];
};

function isTextContentBlock(value: unknown): value is TextContent {
	if (!value || typeof value !== "object") return false;
	return (value as TextContent).type === "text" && typeof (value as TextContent).text === "string";
}

function getMessageText(message: AgentMessage): string {
	if (!("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	const text: string[] = [];
	for (const content of message.content) {
		if (isTextContentBlock(content)) text.push(content.text);
	}
	return text.join("\n");
}

function createAssistantResponse(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

describe("AgentSession plan-reference delivery tracking (issue #4094)", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const cleanups: Array<() => Promise<void>> = [];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-agent-session-plan-ref-setup-bail-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-agent-session-plan-ref-setup-bail-");
		cleanups.length = 0;
	});

	afterEach(async () => {
		for (const cleanup of cleanups) await cleanup();
		cleanups.length = 0;
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	async function createHarness(): Promise<Harness> {
		const observedCalls: ObservedPromptCall[] = [];

		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"task.eager": "default",
			"todo.enabled": false,
			"todo.eager": "default",
			"todo.reminders": false,
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			getToolChoice: () => session?.nextToolChoiceDirective(),
			streamFn: (_model, context) => {
				observedCalls.push({ messageTexts: context.messages.map(message => getMessageText(message)) });
				const response = createAssistantResponse("done");
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: response });
					stream.push({ type: "done", reason: "stop", message: response });
				});
				return stream;
			},
		});

		const session = new AgentSession({ agent, sessionManager, settings, modelRegistry });

		cleanups.push(() => session.dispose());
		return { session, sessionManager, observedCalls };
	}

	/** Write a plan file to the session-scoped local root the executor reads from. */
	function writePlanFile(sessionManager: SessionManager, url: string, content: string): void {
		const resolved = resolveLocalUrlToPath(url, {
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		});
		fs.mkdirSync(path.dirname(resolved), { recursive: true });
		fs.writeFileSync(resolved, content);
	}

	function hasPlanReference(call: ObservedPromptCall | undefined, planUrl: string): boolean {
		if (!call) return false;
		return call.messageTexts.some(text => text.includes("## Existing Plan") && text.includes(planUrl));
	}

	function countPlanReferences(call: ObservedPromptCall | undefined, planUrl: string): number {
		if (!call) return 0;
		return call.messageTexts.filter(text => text.includes("## Existing Plan") && text.includes(planUrl)).length;
	}

	it("re-injects the approved plan on retry when a @-mention read throws mid-setup", async () => {
		const { session, sessionManager, observedCalls } = await createHarness();
		const planUrl = "local://approved-plan.md";
		writePlanFile(sessionManager, planUrl, "# Approved Plan\n\nPHASE-6-MARKER\n");
		session.setPlanReferencePath(planUrl);

		// First post-approval prompt @-mentions a file whose read throws (I/O error).
		// The throw propagates out of the setup path before `agent.prompt`, so no
		// model request ever received the plan reference.
		const readSpy = vi
			.spyOn(fileMentions, "generateFileMentionMessages")
			.mockRejectedValue(new Error("EACCES: permission denied"));
		await expect(session.prompt("review @notes.md and continue")).rejects.toThrow();
		expect(observedCalls).toHaveLength(0);
		readSpy.mockRestore();

		// Retry (no @-mention): the plan reference MUST be re-injected.
		await session.prompt("continue the approved plan");
		expect(observedCalls).toHaveLength(1);
		expect(hasPlanReference(observedCalls[0], planUrl)).toBe(true);
	});

	it("re-injects the approved plan on retry when the prompt is aborted mid-setup", async () => {
		const { session, sessionManager, observedCalls } = await createHarness();
		const planUrl = "local://approved-plan-abort.md";
		writePlanFile(sessionManager, planUrl, "# Approved Plan\n\nABORT-MARKER\n");
		session.setPlanReferencePath(planUrl);

		// Fire a user interrupt (Esc) while the setup is still awaiting the
		// @-mention read: abort() bumps #promptGeneration, so the post-setup
		// generation-bail returns before `agent.prompt`. Nothing is delivered.
		let abortDone: Promise<void> = Promise.resolve();
		const readSpy = vi.spyOn(fileMentions, "generateFileMentionMessages").mockImplementation(async () => {
			abortDone = session.abort({ reason: USER_INTERRUPT_LABEL });
			return [];
		});
		await session.prompt("review @notes.md and continue");
		await abortDone;
		expect(observedCalls).toHaveLength(0);
		readSpy.mockRestore();

		// Retry: the plan reference MUST be re-injected.
		await session.prompt("continue the approved plan");
		expect(observedCalls).toHaveLength(1);
		expect(hasPlanReference(observedCalls[0], planUrl)).toBe(true);
	});

	it.each([
		{
			name: "a tagged prompt withdrawn in the busy idle retry leaves the approved plan for another request",
			withdraw: true,
			reapprove: false,
		},
		{
			name: "a tagged prompt that wins the idle retry does not resend the competing run's plan reference",
			withdraw: false,
			reapprove: false,
		},
		{
			name: "replays only the replacement approval recorded by the competing run",
			withdraw: false,
			reapprove: true,
		},
	])("$name", async ({ withdraw, reapprove }) => {
		const { session, sessionManager, observedCalls } = await createHarness();
		const { agent } = session;
		const planUrl = "local://approved-busy-plan.md";
		const expectedPlanUrl = reapprove ? "local://replacement-busy-plan.md" : planUrl;
		writePlanFile(sessionManager, planUrl, "# Approved Plan\n\nBUSY-PLAN-MARKER\n");
		session.setPlanReferencePath(planUrl);
		fs.writeFileSync(tempDir.join("notes.md"), "Background notes");
		const tag = "bridge-msg-1";
		const retryWaiting = Promise.withResolvers<void>();
		const releaseCompeting = Promise.withResolvers<void>();
		const waitForIdle = agent.waitForIdle.bind(agent);
		const claimSpy = vi.spyOn(agent, "prompt");
		const idleSpy = vi.spyOn(agent, "waitForIdle").mockImplementation(() => {
			if (agent.state.isStreaming) retryWaiting.resolve();
			return waitForIdle();
		});
		const removeGate = agent.addBeforeModelCallHook(async (_signal, context) => {
			const last = context.messages.at(-1);
			if (last && getMessageText(last) === "competing work") await releaseCompeting.promise;
		});
		const readMentions = fileMentions.generateFileMentionMessages;
		let competing: Promise<void> | undefined;
		// The tagged prompt has read the plan, but its @-mention is still being prepared when this run claims the Agent.
		const readSpy = vi.spyOn(fileMentions, "generateFileMentionMessages").mockImplementation((...args) => {
			competing = agent.prompt("competing work");
			return readMentions(...args);
		});

		const sending = sendSessionUserInput(session, "tagged work with @notes.md", { tag });
		try {
			await withTimeout(
				Promise.race([
					retryWaiting.promise,
					sending.then(result => {
						throw new Error(`Prompt returned ${result.handled} before trying to claim the Agent`);
					}),
				]),
				2_000,
				"tagged prompt did not wait for the competing run",
			);
			expect(claimSpy).toHaveBeenCalledTimes(2);
			expect(competing).toBeDefined();
			expect(observedCalls).toHaveLength(0);
			if (reapprove) {
				writePlanFile(sessionManager, expectedPlanUrl, "# Replacement plan\n\nREPLACEMENT-BUSY-MARKER\n");
				session.setPlanReferencePath(expectedPlanUrl);
				sessionManager.appendModeChange("none", { approvedPlanFilePath: expectedPlanUrl });
			}
			if (withdraw) {
				expect(session.withdrawQueued([tag])).toEqual({
					withdrawn: [expect.objectContaining({ tag, state: "admitting" })],
					taken: [],
				});
			}
			releaseCompeting.resolve();
			await competing;
			expect(await sending).toEqual({ handled: withdraw ? "withdrawn" : "prompt" });
			expect(observedCalls).toHaveLength(withdraw ? 1 : 2);
			expect(countPlanReferences(observedCalls[0], expectedPlanUrl)).toBe(1);
			expect(observedCalls[0]?.messageTexts.join("\n")).not.toContain("tagged work");
			if (withdraw) await session.prompt("independent next work");
			expect(observedCalls).toHaveLength(2);
			expect(countPlanReferences(observedCalls[1], expectedPlanUrl)).toBe(1);
			if (reapprove) {
				expect(countPlanReferences(observedCalls[0], planUrl)).toBe(0);
				expect(countPlanReferences(observedCalls[1], planUrl)).toBe(0);
			}
			expect(observedCalls[1]?.messageTexts.join("\n")).toContain(
				withdraw ? "independent next work" : "tagged work",
			);
			if (withdraw) expect(observedCalls[1]?.messageTexts.join("\n")).not.toContain("tagged work");
			expect(
				sessionManager
					.getBranch()
					.filter(entry => entry.type === "custom_message" && entry.customType === "plan-mode-reference"),
			).toHaveLength(1);
		} finally {
			releaseCompeting.resolve();
			removeGate();
			claimSpy.mockRestore();
			idleSpy.mockRestore();
			readSpy.mockRestore();
			await Promise.all([competing, sending]);
		}
	});

	it.each([
		{
			name: "uses the plan approved after a tagged prompt read its earlier reference",
			samePath: false,
			withdraw: false,
		},
		{
			name: "uses a new approval of the same path, not the preview from its earlier approval",
			samePath: true,
			withdraw: false,
		},
		{
			name: "leaves a replacement approval pending when its tagged prompt is withdrawn",
			samePath: true,
			withdraw: true,
		},
	])("$name", async ({ samePath, withdraw }) => {
		const { session, sessionManager, observedCalls } = await createHarness();
		const historyUrl = "local://recorded-approval.md";
		writePlanFile(sessionManager, historyUrl, "# Recorded plan\n\nHISTORY-APPROVAL-MARKER\n");
		session.setPlanReferencePath(historyUrl);
		sessionManager.appendModeChange("none", { approvedPlanFilePath: historyUrl });
		await session.prompt("record the first plan");
		expect(countPlanReferences(observedCalls[0], historyUrl)).toBe(1);

		const oldUrl = "local://old-approval.md";
		const newUrl = samePath ? oldUrl : "local://new-approval.md";
		writePlanFile(sessionManager, oldUrl, "# Old plan\n\nOLD-APPROVAL-MARKER\n");
		session.setPlanReferencePath(oldUrl);
		sessionManager.appendModeChange("none", { approvedPlanFilePath: oldUrl });
		fs.writeFileSync(tempDir.join("notes.md"), "Background notes");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const readMentions = fileMentions.generateFileMentionMessages;
		const gate = vi.spyOn(fileMentions, "generateFileMentionMessages").mockImplementationOnce(async (...args) => {
			entered.resolve();
			await release.promise;
			return readMentions(...args);
		});
		const tag = "bridge-msg-1";
		const sending = sendSessionUserInput(session, "tagged work with @notes.md", { tag });
		try {
			await withTimeout(
				Promise.race([
					entered.promise,
					sending.then(result => {
						throw new Error(`Prompt returned ${result.handled} before reading its file mention`);
					}),
				]),
				2_000,
				"the tagged prompt did not reach its pre-claim file read",
			);
			writePlanFile(sessionManager, newUrl, "# New plan\n\nNEW-APPROVAL-MARKER\n");
			session.setPlanReferencePath(newUrl);
			sessionManager.appendModeChange("none", { approvedPlanFilePath: newUrl });
			if (withdraw) {
				expect(session.withdrawQueued([tag]).withdrawn).toEqual([expect.objectContaining({ state: "admitting" })]);
			}
			release.resolve();
			expect(await sending).toEqual({ handled: withdraw ? "withdrawn" : "prompt" });
			if (withdraw) {
				expect(observedCalls).toHaveLength(1);
				await session.prompt("independent work");
			}
			const first = observedCalls[1];
			expect(countPlanReferences(first, newUrl)).toBe(1);
			expect(countPlanReferences(first, historyUrl)).toBe(1);
			expect(first?.messageTexts.join("\n")).toContain("NEW-APPROVAL-MARKER");
			expect(first?.messageTexts.join("\n")).not.toContain("OLD-APPROVAL-MARKER");
			if (!samePath) expect(countPlanReferences(first, oldUrl)).toBe(0);
			if (withdraw) expect(first?.messageTexts.join("\n")).not.toContain("tagged work");

			await session.prompt("independent next work");
			expect(countPlanReferences(observedCalls[2], newUrl)).toBe(1);
			expect(
				sessionManager
					.getBranch()
					.filter(entry => entry.type === "custom_message" && entry.customType === "plan-mode-reference"),
			).toHaveLength(2);
		} finally {
			release.resolve();
			gate.mockRestore();
			await sending;
		}
	});

	it.each([
		{ name: "rebuilds a claimed tagged draft when approval changes at the model gate", stop: false },
		{ name: "does not record or consume a stale approval when the model gate stops the tagged prompt", stop: true },
	])("$name", async ({ stop }) => {
		const { session, sessionManager, observedCalls } = await createHarness();
		const planUrl = "local://gate-approval.md";
		writePlanFile(sessionManager, planUrl, "# Approved plan\n\nBEFORE-GATE\n");
		session.setPlanReferencePath(planUrl);
		const entered = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		let firstGate = true;
		const removeGate = session.agent.addBeforeModelCall(async context => {
			if (!firstGate) return;
			firstGate = false;
			entered.resolve(context.messages.map(getMessageText).join("\n"));
			await release.promise;
			if (stop) return { stop: true };
		});
		const sending = sendSessionUserInput(session, "tagged gate work", { tag: "gate-tag" });
		try {
			const initialDraft = await withTimeout(
				Promise.race([
					entered.promise,
					sending.then(result => {
						throw new Error(`Prompt returned ${result.handled} before the model gate`);
					}),
				]),
				2_000,
				"the tagged prompt did not reach the model gate",
			);
			expect(initialDraft).toContain("BEFORE-GATE");
			writePlanFile(sessionManager, planUrl, "# Reapproved plan\n\nAFTER-GATE\n");
			session.setPlanReferencePath(planUrl);
			release.resolve();
			expect(await sending).toEqual({ handled: "prompt" });
			if (stop) {
				expect(observedCalls).toHaveLength(0);
				expect(session.messages.map(getMessageText).join("\n")).not.toContain("BEFORE-GATE");
				await session.prompt("next request after the stop");
			}
			expect(countPlanReferences(observedCalls[0], planUrl)).toBe(1);
			expect(observedCalls[0]?.messageTexts.join("\n")).toContain("AFTER-GATE");
			expect(observedCalls[0]?.messageTexts.join("\n")).not.toContain("BEFORE-GATE");
			await session.prompt("continue the current approval");
			expect(countPlanReferences(observedCalls[1], planUrl)).toBe(1);
		} finally {
			release.resolve();
			removeGate();
			await sending;
		}
	});

	it("delivers the approved plan exactly once when setup succeeds", async () => {
		const { session, sessionManager, observedCalls } = await createHarness();
		const planUrl = "local://approved-plan-once.md";
		writePlanFile(sessionManager, planUrl, "# Approved Plan\n\nONCE-MARKER\n");
		session.setPlanReferencePath(planUrl);

		// First prompt reaches agent.prompt: the plan reference is delivered once
		// and the flag is committed to the delivered state.
		await session.prompt("start executing the approved plan");
		expect(observedCalls).toHaveLength(1);
		expect(countPlanReferences(observedCalls[0], planUrl)).toBe(1);

		// Second prompt: the flag stays committed, so no SECOND copy is injected.
		// The turn-1 reference persists in history (that is correct context), so
		// the guard is that the count does not grow — not that it is absent.
		await session.prompt("keep going");
		expect(observedCalls).toHaveLength(2);
		expect(countPlanReferences(observedCalls[1], planUrl)).toBe(1);
	});

	it.each([
		{
			name: "does not let a reference in history hide a newly approved plan from a continuation",
			resetMode: true,
		},
		{ name: "starts a new approval even without a plan mode reset", resetMode: false },
	])("$name", async ({ resetMode }) => {
		const { session, sessionManager, observedCalls } = await createHarness();
		const oldUrl = "local://first-approved-plan.md";
		const newUrl = "local://second-approved-plan.md";
		writePlanFile(sessionManager, oldUrl, "# First plan\n\nFIRST-PLAN\n");
		writePlanFile(sessionManager, newUrl, "# Second plan\n\nSECOND-PLAN\n");
		session.setPlanReferencePath(oldUrl);
		await session.prompt("work on the first plan");
		if (resetMode) {
			session.setPlanModeState({ enabled: true, planFilePath: newUrl });
			session.setPlanModeState(undefined);
		}
		session.setPlanReferencePath(newUrl);
		sessionManager.appendModeChange("none", { approvedPlanFilePath: newUrl });

		await session.agent.prompt("continue on the second plan");
		expect(countPlanReferences(observedCalls[1], oldUrl)).toBe(1);
		expect(countPlanReferences(observedCalls[1], newUrl)).toBe(1);
	});
});
