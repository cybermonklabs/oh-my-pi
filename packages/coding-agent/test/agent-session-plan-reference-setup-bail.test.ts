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
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionManager } from "../src/session/session-manager";
import * as fs from "node:fs";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { sendSessionUserInput } from "../src/extensibility/extensions/send-user-input-handler";
import { convertToLlm, USER_INTERRUPT_LABEL } from "../src/session/messages";
import * as fileMentions from "../src/utils/file-mentions";
import { messageTexts, useSessionHarness, writeLocalUrl } from "./helpers/agent-session-8";

describe("AgentSession plan-reference delivery tracking (issue #4094)", () => {
	const harness = useSessionHarness();
	const planUrl = "local://approved-plan.md";

	function setup() {
		const { session, sessionManager, mock } = harness.create({
			settings: { "todo.enabled": false, "todo.reminders": false },
			agent: { convertToLlm },
			mock: { handler: () => ({ content: ["done"] }) },
		});
		writeLocalUrl(sessionManager, planUrl, "# Approved Plan\n\nPLAN-MARKER\n");
		session.setPlanReferencePath(planUrl);
		/** Plan references in each model request so far. */
		const planCounts = () =>
			mock.calls.map(
				call =>
					messageTexts(call.context.messages).filter(
						text => text.includes("## Existing Plan") && text.includes(planUrl),
					).length,
			);
		return { session, planCounts };
	}

	type ObservedPromptCall = { messageTexts: string[] };

	/** OLD's harness on this tree's session harness: each request's message texts, in order. */
	async function createHarness() {
		const { session, sessionManager } = harness.create({
			settings: { "task.eager": "default", "todo.enabled": false, "todo.eager": "default", "todo.reminders": false },
			agent: { convertToLlm },
			mock: { handler: () => ({ content: ["done"] }) },
		});
		const observedCalls: ObservedPromptCall[] = [];
		const streamFn = session.agent.streamFn;
		session.agent.streamFn = (model, context, options) => {
			observedCalls.push({ messageTexts: messageTexts(context.messages) });
			return streamFn(model, context, options);
		};
		return { session, sessionManager, observedCalls };
	}

	const tempDir = { join: (...parts: string[]) => path.join(harness.cwd, ...parts) };

	function getMessageText(message: AgentMessage): string {
		if (!("content" in message)) return "";
		if (typeof message.content === "string") return message.content;
		if (!Array.isArray(message.content)) return "";
		return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
	}

	function writePlanFile(sessionManager: SessionManager, url: string, content: string): void {
		writeLocalUrl(sessionManager, url, content);
	}

	function countPlanReferences(call: ObservedPromptCall | undefined, url: string): number {
		if (!call) return 0;
		return call.messageTexts.filter(text => text.includes("## Existing Plan") && text.includes(url)).length;
	}

	it("re-injects the approved plan on retry when a @-mention read throws mid-setup", async () => {
		const { session, planCounts } = setup();
		const readSpy = vi
			.spyOn(fileMentions, "generateFileMentionMessages")
			.mockRejectedValue(new Error("EACCES: permission denied"));
		await expect(session.prompt("review @notes.md and continue")).rejects.toThrow();
		expect(planCounts()).toEqual([]);
		readSpy.mockRestore();

		await session.prompt("continue the approved plan");
		expect(planCounts()).toEqual([1]);
	});

	it("re-injects the approved plan on retry when the prompt is aborted mid-setup", async () => {
		const { session, planCounts } = setup();
		// Esc during the @-mention read bumps the prompt generation, so setup bails before `agent.prompt`.
		let abortDone: Promise<void> = Promise.resolve();
		const readSpy = vi.spyOn(fileMentions, "generateFileMentionMessages").mockImplementation(async () => {
			abortDone = session.abort({ reason: USER_INTERRUPT_LABEL });
			return [];
		});
		await session.prompt("review @notes.md and continue");
		await abortDone;
		expect(planCounts()).toEqual([]);
		readSpy.mockRestore();

		await session.prompt("continue the approved plan");
		expect(planCounts()).toEqual([1]);
	});

	it.each([
		{
			name: "a tagged prompt that wins the idle retry does not resend the competing run's plan reference",
			reapprove: false,
		},
		{
			name: "replays only the replacement approval recorded by the competing run",
			reapprove: true,
		},
	])("$name", async ({ reapprove }) => {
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
			expect(session.withdrawQueued([tag], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [tag] });
			releaseCompeting.resolve();
			await competing;
			expect(await sending).toEqual({ handled: "prompt" });
			expect(observedCalls).toHaveLength(2);
			expect(countPlanReferences(observedCalls[0], expectedPlanUrl)).toBe(1);
			expect(observedCalls[0]?.messageTexts.join("\n")).not.toContain("tagged work");
			expect(countPlanReferences(observedCalls[1], expectedPlanUrl)).toBe(1);
			if (reapprove) {
				expect(countPlanReferences(observedCalls[0], planUrl)).toBe(0);
				expect(countPlanReferences(observedCalls[1], planUrl)).toBe(0);
			}
			expect(observedCalls[1]?.messageTexts.join("\n")).toContain("tagged work");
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
		},
		{
			name: "uses a new approval of the same path, not the preview from its earlier approval",
			samePath: true,
		},
	])("$name", async ({ samePath }) => {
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
			release.resolve();
			expect(await sending).toEqual({ handled: "prompt" });
			const first = observedCalls[1];
			expect(countPlanReferences(first, newUrl)).toBe(1);
			expect(countPlanReferences(first, historyUrl)).toBe(1);
			expect(first?.messageTexts.join("\n")).toContain("NEW-APPROVAL-MARKER");
			expect(first?.messageTexts.join("\n")).not.toContain("OLD-APPROVAL-MARKER");
			if (!samePath) expect(countPlanReferences(first, oldUrl)).toBe(0);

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

	it("delivers the approved plan exactly once when setup succeeds", async () => {
		const { session, planCounts } = setup();
		await session.prompt("start executing the approved plan");
		// The turn-1 copy stays in history; the second request must not add another.
		await session.prompt("keep going");
		expect(planCounts()).toEqual([1, 1]);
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
