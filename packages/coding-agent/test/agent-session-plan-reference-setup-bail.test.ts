/**
 * The approved-plan reference is marked sent only once a prompt reaches `agent.prompt`. A prompt that bails or
 * throws during setup leaves it unsent, so the retry re-injects the plan; a delivered prompt sends it exactly once.
 *
 * The model works by the plan the person approved last: the first request after an approval carries it, whether a
 * prompt or the queue starts that request, and never an older one that was read before the approval.
 */
import { describe, expect, it, vi } from "bun:test";
import type { ExtensionAPI } from "../src/extensibility/extensions/types";
import type { AgentSession } from "../src/session/agent-session";
import { convertToLlm, USER_INTERRUPT_LABEL } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import * as fileMentions from "../src/utils/file-mentions";
import {
	inlineExtensionRunner,
	messageTexts,
	useSessionHarness,
	userMessage,
	writeLocalUrl,
} from "./helpers/agent-session-8";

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

	it("delivers the approved plan exactly once when setup succeeds", async () => {
		const { session, planCounts } = setup();
		await session.prompt("start executing the approved plan");
		// The turn-1 copy stays in history; the second request must not add another.
		await session.prompt("keep going");
		expect(planCounts()).toEqual([1, 1]);
	});

	/** A session whose requests wait in `onRequest`, with a way to approve a plan as a plan review does. */
	async function planSession(options: { on?: (pi: ExtensionAPI) => void; onRequest?: () => Promise<void> } = {}) {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const { on } = options;
		const extensionRunner = on && (await inlineExtensionRunner(harness, sessionManager, pi => on(pi)));
		const { session, mock } = harness.create({
			sessionManager,
			settings: { "todo.enabled": false, "todo.reminders": false },
			agent: { convertToLlm },
			mock: {
				handler: async () => {
					await options.onRequest?.();
					return { content: ["done"] };
				},
			},
			config: extensionRunner ? { extensionRunner } : {},
		});
		const approve = (url: string, text: string): void => {
			writeLocalUrl(sessionManager, url, text);
			session.setPlanReferencePath(url);
			sessionManager.appendModeChange("none", { approvedPlanFilePath: url });
		};
		/** How often each request so far carries `text`. */
		const carried = (text: string): number[] =>
			mock.calls.map(call => messageTexts(call.context.messages).filter(content => content.includes(text)).length);
		const recorded = (): number =>
			sessionManager
				.getBranch()
				.filter(entry => entry.type === "custom_message" && entry.customType === "plan-mode-reference").length;
		return { session, approve, carried, recorded };
	}

	/** A point the code under test parks at until the test opens it. */
	function gate() {
		const reached = Promise.withResolvers<void>();
		const opened = Promise.withResolvers<void>();
		return {
			reached: reached.promise,
			open: opened.resolve,
			pass: async () => {
				reached.resolve();
				await opened.promise;
			},
		};
	}

	const prompt = (session: AgentSession) => session.prompt("work");
	const steer = async (session: AgentSession) => {
		await session.steer("work");
		await session.waitForIdle();
	};

	it.each([
		{ name: "a prompt, another file", send: prompt, newUrl: "local://new-plan.md" },
		{ name: "a prompt, the same file", send: prompt, newUrl: "local://old-plan.md" },
		{ name: "a queued message", send: steer, newUrl: "local://new-plan.md" },
	])(
		"sends the plan approved while the request was prepared instead of the one before: $name",
		async ({ send, newUrl }) => {
			const preparing = gate();
			let runs = 0;
			const { session, approve, carried, recorded } = await planSession({
				on: pi => {
					pi.on("before_agent_start", async () => {
						if (++runs === 2) await preparing.pass();
					});
				},
			});
			approve("local://recorded-plan.md", "RECORDED-PLAN");
			await session.prompt("record the first plan");
			approve("local://old-plan.md", "OLD-PLAN");
			const sending = send(session);
			await preparing.reached;
			approve(newUrl, "NEW-PLAN");
			preparing.open();
			await sending;

			await session.prompt("next work");
			expect(carried("RECORDED-PLAN")).toEqual([1, 1, 1]);
			expect(carried("OLD-PLAN")).toEqual([0, 0, 0]);
			expect(carried("NEW-PLAN")).toEqual([0, 1, 1]);
			expect(recorded()).toBe(2);
		},
	);

	it.each<[string, (session: AgentSession) => Promise<void>]>([
		["a steer", session => session.steer("queued work")],
		["a follow-up", session => session.followUp("queued work")],
		["an agent's follow-up", session => session.followUp("queued work", undefined, { synthetic: true })],
	])("sends the approved plan once with the first request from the queue: %s", async (_name, queue) => {
		const { session, approve, carried } = await planSession();
		approve(planUrl, "PLAN-MARKER");
		await queue(session);
		await session.waitForIdle();
		await session.prompt("next work");
		expect(carried("queued work")).toEqual([1, 1]);
		expect(carried("PLAN-MARKER")).toEqual([1, 1]);
	});

	it.each([
		{ name: "after plan mode", planMode: true },
		{ name: "without plan mode", planMode: false },
	])("sends a second approved plan although the history holds the first one's: $name", async ({ planMode }) => {
		const { session, approve, carried } = await planSession();
		approve("local://first-plan.md", "FIRST-PLAN");
		await session.prompt("work on the first plan");
		if (planMode) {
			session.setPlanModeState({ enabled: true, planFilePath: "local://second-plan.md" });
			session.setPlanModeState(undefined);
		}
		approve("local://second-plan.md", "SECOND-PLAN");
		await steer(session);
		expect(carried("FIRST-PLAN")).toEqual([1, 1]);
		expect(carried("SECOND-PLAN")).toEqual([0, 1]);
	});

	it("keeps the plan for the next request when the queued message it went with was stopped before its own", async () => {
		const { session, approve, carried, recorded } = await planSession();
		approve(planUrl, "PLAN-MARKER");
		let aborting: Promise<void> | undefined;
		session.agent.addBeforeModelCallHook(() => {
			aborting ??= session.abort();
		});
		await session.steer("queued work");
		await session.waitForIdle();
		await aborting;
		await session.waitForQueueDrain();
		await session.waitForIdle();
		expect(aborting).toBeDefined();
		expect(carried("PLAN-MARKER")).toEqual([1]);
		expect(recorded()).toBe(1);
	});

	it.each([
		{ name: "a waiting prompt does not send the plan again that a queued message took along", reapprove: false },
		{ name: "a waiting prompt sends only the plan approved while it waited", reapprove: true },
	])("$name", async ({ reapprove }) => {
		const preparing = gate();
		const answering = gate();
		let requests = 0;
		const { session, approve, carried, recorded } = await planSession({
			on: pi =>
				pi.on("before_agent_start", (event, _ctx) =>
					event.prompt === "waiting work" ? preparing.pass() : undefined,
				),
			onRequest: async () => {
				if (++requests === 1) await answering.pass();
			},
		});
		const { agent } = session;
		const waiting = Promise.withResolvers<void>();
		const waitForIdle = agent.waitForIdle.bind(agent);
		vi.spyOn(agent, "waitForIdle").mockImplementation(() => {
			if (agent.state.isStreaming) waiting.resolve();
			return waitForIdle();
		});
		agent.appendMessage(userMessage("pending question"));
		approve(planUrl, "PLAN-MARKER");
		const sending = session.prompt("waiting work");
		await preparing.reached;
		// The run of the pending question starts first and takes the queue along.
		agent.steer(userMessage("queued work"));
		session.resumeAfterAskReanswer();
		await answering.reached;
		preparing.open();
		await waiting.promise;
		if (reapprove) approve("local://replacement-plan.md", "REPLACEMENT-PLAN");
		answering.open();
		await sending;

		expect(carried("waiting work")).toEqual([0, 1]);
		expect(carried("PLAN-MARKER")).toEqual([1, 1]);
		expect(carried("REPLACEMENT-PLAN")).toEqual([0, reapprove ? 1 : 0]);
		expect(recorded()).toBe(reapprove ? 2 : 1);
	});
});
