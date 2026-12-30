/**
 * An unstructured subagent run whose rate-limited (429) turn the session's retry removed ends idle on
 * a tool call, with "Retry cancelled" as the retry's end. That end comes from an explicit stop (a
 * focused Stop, `abortRetry()`) and from the session's own scheduling (compaction owning the session
 * when the continuation is due) alike. After an explicit stop the run ends as it did before the
 * final-message reminder existed: no reminder, no further provider request. After a skip by the
 * session's own scheduling the run is asked for its final message and answers. The session reports
 * the explicit stop (`explicitlyStopped`) until its next run starts. A run whose empty replies the
 * retry gave up on is not prompted again: not reminded, and not sent its next step.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubTool, useSessionHarness } from "../helpers/agent-session-9";

const TASK = "Call the tool and tell me the result.";
const ANSWER = "The tool returned its result.";

describe("a subagent run without a yield tool whose 429 turn the retry removed", () => {
	const harness = useSessionHarness();
	afterEach(() => vi.restoreAllMocks());

	/**
	 * Drives `session` as a subagent run with no output schema, so with no `yield` tool. `prompts` lists
	 * what the run was sent: the text of each prompt the executor gave it, "reminder" for a reminder.
	 */
	function drive(
		session: AgentSession,
		settings: Settings,
		id: string,
		extra: { steps?: string[]; signal?: AbortSignal } = {},
	) {
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} as CreateAgentSessionResult);
		const prompt = vi.spyOn(session, "prompt");
		const retryEnds: Array<string | undefined> = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEnds.push(event.finalError);
		});
		const completed = runSubprocess({
			id,
			cwd: harness.dir.path(),
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: extra.steps?.[0] ?? TASK,
			index: 0,
			settings,
			modelRegistry: harness.registry,
			enableLsp: false,
			...extra,
		}).finally(unsubscribe);
		const prompts = () => prompt.mock.calls.map(([text, options]) => (options?.synthetic ? "reminder" : text));
		return { completed, prompts, retryEnds };
	}

	/**
	 * A session whose second provider request returns 429 after the first one's tool call, and whose
	 * retry would answer. `removed` resolves as the retry removes the 429 turn, before its backoff
	 * starts; `onRemoved` runs at that moment.
	 */
	function createRetrySession(baseDelayMs: number, onRemoved?: () => void) {
		const model = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", name: "read_test", arguments: {} }] },
				{ throw: `429 rate_limit_error: Too Many Requests. retry-after-ms=${baseDelayMs}` },
				{ content: [ANSWER] },
			],
		});
		const { session, agent, settings } = harness.create({
			tools: [stubTool("read_test")],
			streamFn: model.stream,
			defaultRole: true,
			settings: {
				"compaction.enabled": false,
				"features.unexpectedStopDetection": "none",
				"retry.enabled": true,
				"retry.baseDelayMs": baseDelayMs,
				"retry.maxDelayMs": 40000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
		});
		const removed = Promise.withResolvers<void>();
		const replaceMessages = agent.replaceMessages.bind(agent);
		vi.spyOn(agent, "replaceMessages").mockImplementation(messages => {
			replaceMessages(messages);
			if (session.isRetrying && session.getLastAssistantMessage()?.stopReason === "toolUse") {
				onRemoved?.();
				removed.resolve();
			}
		});
		return { model, session, settings, removed: removed.promise };
	}

	/** Drives a {@link createRetrySession} session as an unstructured subagent run. */
	function start(id: string, baseDelayMs: number, onRemoved?: () => void, signal?: AbortSignal) {
		const { model, session, settings, removed } = createRetrySession(baseDelayMs, onRemoved);
		const { completed, prompts, retryEnds } = drive(session, settings, id, { signal });
		const removedBeforeEnd = Promise.race([
			removed,
			completed.then(result => {
				throw new Error(`The drive ended before the retry removed the 429 turn: ${JSON.stringify(result)}`);
			}),
		]);
		const observe = async () => {
			const result = await completed;
			return {
				retryEnds,
				prompts: prompts(),
				providerRequests: model.calls.length,
				exitCode: result.exitCode,
				output: result.output,
				stderr: result.stderr,
			};
		};
		return { session, removedBeforeEnd, observe };
	}

	it.each(["focused Stop", "abortRetry"] as const)(
		"ends the run on an explicit stop during the backoff, with no reminder and no further request (%s)",
		async stop => {
			const run = start(`empty-final-retry-stop-${stop === "abortRetry" ? "cancel" : "stop"}`, 20000);
			await run.removedBeforeEnd;
			expect({
				last: run.session.getLastAssistantMessage()?.stopReason,
				retrying: run.session.isRetrying,
				requestInFlight: run.session.isRetryRequestInFlight,
			}).toEqual({ last: "toolUse", retrying: true, requestInFlight: false });
			if (stop === "focused Stop") await run.session.abort({ reason: USER_INTERRUPT_LABEL });
			else run.session.abortRetry();

			// As before the final-message reminder: the assignment's two requests (its tool call and
			// the 429), then the run ends unanswered.
			expect(await run.observe()).toEqual({
				retryEnds: ["Retry cancelled"],
				prompts: [TASK],
				providerRequests: 2,
				exitCode: 1,
				output: "",
				stderr: "Subagent ended after a tool result without answering or yielding",
			});
		},
	);

	it("ends the run when the parent stops it during the backoff, with no reminder and no further request", async () => {
		const parent = new AbortController();
		const run = start("empty-final-retry-stop-parent", 20000, undefined, parent.signal);
		await run.removedBeforeEnd;
		parent.abort();

		expect(await run.observe()).toMatchObject({ prompts: [TASK], providerRequests: 2, exitCode: 1 });
	});

	it("asks a run whose retry an internal abort cancelled during the backoff for its final message", async () => {
		// An abort with no interrupt reason (a budget stop's, a turn stop's) cancels the retry inside
		// the session; it is not an explicit stop, so the reminder still goes out.
		const run = start("empty-final-retry-internal-abort", 20000);
		await run.removedBeforeEnd;
		await run.session.abort();

		expect({ ...(await run.observe()), stopped: run.session.explicitlyStopped }).toMatchObject({
			retryEnds: ["Retry cancelled"],
			prompts: [TASK, "reminder"],
			providerRequests: 3,
			exitCode: 0,
			output: ANSWER,
			stopped: false,
		});
	});

	it("asks a run whose retry continuation compaction skipped for its final message, and returns the answer", async () => {
		// Compaction owns the session when the continuation is due, so the scheduler skips it; it is
		// over by the time the retry closed.
		let compacting = false;
		const run = start("empty-final-retry-compaction-skip", 1, () => {
			compacting = true;
		});
		Object.defineProperty(run.session, "isCompacting", { configurable: true, get: () => compacting });
		const unsubscribe = run.session.subscribe(event => {
			if (event.type === "auto_retry_end") compacting = false;
		});
		await run.removedBeforeEnd;

		const observed = await run.observe();
		unsubscribe();
		expect(observed).toEqual({
			retryEnds: ["Retry cancelled"],
			prompts: [TASK, "reminder"],
			providerRequests: 3,
			exitCode: 0,
			output: ANSWER,
			stderr: "",
		});
	});

	it("ends a run whose session's retry gave up on empty replies, with no reminder and no further request", async () => {
		// The tool call, then empty replies: the session retries an empty stop three times, then
		// drops the last one and ends the retry unsuccessfully. A reminder would start that cycle again.
		const model = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", name: "read_test", arguments: {} }] },
				...Array.from({ length: 12 }, () => ({ content: [] })),
			],
		});
		const { session, settings } = harness.create({
			tools: [stubTool("read_test")],
			streamFn: model.stream,
			defaultRole: true,
			settings: { "compaction.enabled": false, "features.unexpectedStopDetection": "none", "retry.enabled": true },
		});
		const { completed, prompts } = drive(session, settings, "empty-final-empty-stop-cap");
		const result = await completed;

		// As before the final-message reminder: the tool call, the empty reply and its three retries.
		expect({ prompts: prompts(), providerRequests: model.calls.length, exitCode: result.exitCode }).toEqual({
			prompts: [TASK],
			providerRequests: 5,
			exitCode: 1,
		});
	});

	it.each([true, false])(
		"sends the last step only after the middle step answers (middle step answers: %s)",
		async answered => {
			// Unanswered, the middle step's empty reply and its three retries all come back empty; the
			// session drops them, so the last message it holds is the first step's answer.
			const model = createMockModel({
				responses: [
					{ content: ["First step answered."] },
					...(answered
						? [{ content: ["Middle step answered."] }]
						: Array.from({ length: 4 }, () => ({ content: [] }))),
					{ content: ["Last step answered."] },
				],
			});
			const { session, settings } = harness.create({
				streamFn: model.stream,
				defaultRole: true,
				settings: {
					"compaction.enabled": false,
					"features.unexpectedStopDetection": "none",
					"retry.enabled": true,
				},
			});
			const { completed, prompts, retryEnds } = drive(session, settings, `empty-final-middle-step-${answered}`, {
				steps: ["first", "middle", "last"],
			});
			const result = await completed;

			expect({
				prompts: prompts(),
				providerRequests: model.calls.length,
				exitCode: result.exitCode,
				gaveUp: retryEnds.some(end => end?.includes("after retry cap")),
			}).toEqual(
				answered
					? { prompts: ["first", "middle", "last"], providerRequests: 3, exitCode: 0, gaveUp: false }
					: { prompts: ["first", "middle"], providerRequests: 5, exitCode: 1, gaveUp: true },
			);
			if (answered) expect(result.output).toBe("Last step answered.");
		},
	);

	it("holds the explicit stop until the session's next run starts", async () => {
		const { session, removed } = createRetrySession(20000);
		const first = session.prompt(TASK).catch(() => undefined);
		await removed;
		const beforeStop = session.explicitlyStopped;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await first;
		const afterStop = session.explicitlyStopped;
		await session.prompt("Go on.");

		expect({
			beforeStop,
			afterStop,
			afterNextRun: session.explicitlyStopped,
			answer: session
				.getLastAssistantMessage()
				?.content.flatMap(block => (block.type === "text" ? [block.text] : [])),
		}).toEqual({ beforeStop: false, afterStop: true, afterNextRun: false, answer: [ANSWER] });
	});
});
