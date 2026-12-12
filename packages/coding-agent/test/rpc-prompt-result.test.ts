import { describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	reportPromptResult,
	watchAndReportPromptResult,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { ExtensionActions } from "../src/extensibility/extensions/types";
import { initializeExtensions } from "../src/modes/runtime-init";
import { type AgentSession, type AgentSessionEvent } from "../src/session/agent-session";
import type { CostCapRefusal } from "../src/session/cost-gate";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { HeldFileSessionStorage } from "./fixtures/startup-write/file-write-hold";
import { expectWireResult, withRawRpc } from "./helpers/raw-rpc";
import { useStartupSessionHarness } from "./helpers/startup-session-harness";

/** Prompt results for a fake session whose streaming state the test drives. */
function createHarness() {
	const frames: object[] = [];
	const session = {
		isStreaming: false,
		hasAdmittedSubmission: false,
		queuedMessageCount: 0,
		hasPendingAsyncWork: () => false,
	};
	const results = new RpcPromptResults(session, frame => frames.push(frame));
	return { frames, session, results };
}

/**
 * prompt_result frames are deferred one macrotask behind the command response: the
 * first hop drains the prompt's microtask chain, the second runs the deferred writes.
 */
async function flushFrames(): Promise<void> {
	for (let hop = 0; hop < 2; hop++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

function assistant(fields: Record<string, unknown>): AgentMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		stopReason: "stop",
		timestamp: 0,
		...fields,
	} as unknown as AgentMessage;
}

function agentEnd(messages: AgentMessage[], isTerminal?: boolean): Extract<AgentSessionEvent, { type: "agent_end" }> {
	return { type: "agent_end", messages, ...(isTerminal === undefined ? {} : { isTerminal }) };
}

const agentStart: AgentSessionEvent = { type: "agent_start" };

describe("RpcPromptResults", () => {
	test("reports a joined prompt only at the terminal agent_end, not a non-terminal settle", async () => {
		const { frames, session, results } = createHarness();
		session.isStreaming = true;
		const ticket = results.begin("req_1");
		results.settle(ticket);

		results.observe(agentEnd([assistant({ stopReason: "toolUse" })], false));
		await flushFrames();
		expect(frames).toEqual([]);

		results.observe(agentStart);
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "stop" })]));
		await flushFrames();
		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_1", agentInvoked: true, status: "completed", sessionSettled: true },
		]);
	});

	test("reports the prompt's own run when a stale terminal agent_end arrives after acceptance", async () => {
		const { frames, results } = createHarness();
		const ticket = results.begin("req_2");
		// The previous prompt's run fails and settles after req_2 was accepted.
		results.observe(agentEnd([assistant({ stopReason: "error", errorMessage: "old failure" })]));
		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "stop" })]));
		results.settle(ticket);
		await flushFrames();

		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_2", agentInvoked: true, status: "completed", sessionSettled: true },
		]);
	});

	test("waits for the continuation when the prompt resolves idle after a non-terminal settle", async () => {
		const { frames, results } = createHarness();
		const ticket = results.begin("req_3");
		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "stop" })], false));
		results.settle(ticket);
		await flushFrames();
		expect(frames).toEqual([]);

		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_3", agentInvoked: true, status: "aborted", sessionSettled: true },
		]);
	});

	test("reports at the agent's yield while background work can still wake the session", async () => {
		const { frames, session, results } = createHarness();
		const ticket = results.begin("req_bg");
		results.observe(agentStart);
		// The turn is complete but an async job will deliver and resume the session.
		session.hasPendingAsyncWork = () => true;
		results.observe({
			type: "agent_end",
			messages: [assistant({ stopReason: "stop" })],
			isTerminal: false,
			yielded: true,
		});
		results.settle(ticket);
		await flushFrames();

		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_bg", agentInvoked: true, status: "completed", sessionSettled: false },
		]);
	});

	test("reports aborted when the prompt settles without any run (abort won before dispatch)", async () => {
		const { frames, results } = createHarness();
		results.settle(results.begin("req_4"));
		await flushFrames();

		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_4", agentInvoked: true, status: "aborted", sessionSettled: true },
		]);
	});

	test("reports provider failures without OMP-local diagnostics and classifies retryability", async () => {
		const { frames, session, results } = createHarness();
		session.isStreaming = true;
		// Still streaming when the results are written: the session is not settled.
		results.settle(results.begin("req_bad"));
		results.observe(
			agentEnd([
				assistant({
					stopReason: "error",
					errorStatus: 400,
					errorMessage:
						"400 invalid_request_error: messages.0: bad block\nraw-http-request=/home/u/.omp/logs/x.json",
				}),
			]),
		);
		results.settle(results.begin("req_busy"));
		results.observe(
			agentEnd([
				assistant({ stopReason: "error", errorStatus: 529, errorMessage: "529 overloaded_error: Overloaded" }),
			]),
		);
		await flushFrames();

		expect(frames).toEqual([
			{
				type: "prompt_result",
				id: "req_bad",
				agentInvoked: true,
				status: "error",
				sessionSettled: false,
				error: {
					message: "400 invalid_request_error: messages.0: bad block",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					httpStatus: 400,
					retryable: false,
				},
			},
			{
				type: "prompt_result",
				id: "req_busy",
				agentInvoked: true,
				status: "error",
				sessionSettled: false,
				error: {
					message: "529 overloaded_error: Overloaded",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					httpStatus: 529,
					retryable: true,
				},
			},
		]);
	});

	test("reports an interrupted prompt's own aborted run, not the replacement run still streaming", async () => {
		const { frames, session, results } = createHarness();
		const interrupted = results.begin("req_old");
		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		const replacement = results.begin("req_new");
		results.observe(agentStart);
		session.isStreaming = true;
		// The interrupted prompt's promise resolves only after the replacement run began.
		results.settle(interrupted);
		results.settle(replacement);
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "stop" })]));
		await flushFrames();

		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_old", agentInvoked: true, status: "aborted", sessionSettled: true },
			{ type: "prompt_result", id: "req_new", agentInvoked: true, status: "completed", sessionSettled: true },
		]);
	});

	test("aborts every open prompt on a session transition", async () => {
		const { frames, session, results } = createHarness();
		session.isStreaming = true;
		results.settle(results.begin("req_queued"));
		const running = results.begin("req_running");
		results.observe(agentStart);
		results.abortOpen();
		// The detached run never publishes its terminal; the running prompt resolves afterwards.
		session.isStreaming = false;
		results.settle(running);
		results.observe(agentEnd([assistant({ stopReason: "stop" })]));
		await flushFrames();

		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_queued", agentInvoked: true, status: "aborted", sessionSettled: true },
			{ type: "prompt_result", id: "req_running", agentInvoked: true, status: "aborted", sessionSettled: true },
		]);
	});

	test("writes prompt_result after output queued synchronously with the settle", async () => {
		const frames: object[] = [];
		const results = new RpcPromptResults(
			{ isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0, hasPendingAsyncWork: () => false },
			frame => frames.push(frame),
		);
		results.completeLocal(results.begin("req_6"));
		frames.push({ type: "response", id: "req_6" });
		await flushFrames();

		expect(frames).toEqual([
			{ type: "response", id: "req_6" },
			{ type: "prompt_result", id: "req_6", agentInvoked: false, status: "completed", sessionSettled: true },
		]);
	});

	test("reports a run the cost gate stopped as an error with code cost_cap, and only that run", async () => {
		const frames: object[] = [];
		const session = {
			isStreaming: false,
			hasAdmittedSubmission: false,
			queuedMessageCount: 0,
			hasPendingAsyncWork: () => false,
		};
		const gate: { refusal?: CostCapRefusal } = {};
		const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
			costCapRefusal: () => gate.refusal,
		});
		const message = "Cost cap reached: this session spent $1.50 of its $1.00 cap";

		const capped = results.begin("req_cap");
		results.observe(agentStart);
		gate.refusal = { spent: 1.5, cap: 1, message };
		results.observe(agentEnd([assistant({ stopReason: "aborted", errorMessage: message })]));
		results.settle(capped);
		// The next run sends its request (the cap was raised) and ends normally.
		const next = results.begin("req_next");
		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "stop" })]));
		results.settle(next);
		await flushFrames();

		expect(frames).toEqual([
			{
				type: "prompt_result",
				id: "req_cap",
				agentInvoked: true,
				status: "error",
				error: { message, retryable: false, code: "cost_cap" },
				sessionSettled: true,
			},
			{ type: "prompt_result", id: "req_next", agentInvoked: true, status: "completed", sessionSettled: true },
		]);
	});

	test("reports a prompt the cost gate refused before dispatch as cost_cap, then settles the session", async () => {
		const { frames, session } = createHarness();
		const watcher = new RpcSessionSettleWatcher({ ...session, settleAsyncWork: async () => {} }, frame =>
			frames.push(frame),
		);
		// An earlier run's stretch is still open: its settle check saw this prompt admitted.
		watcher.markActive();
		const gate: { refusal?: CostCapRefusal } = {};
		const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
			costCapRefusal: () => gate.refusal,
			settledWithoutRun: () => void watcher.check(),
		});
		const message = "Cost cap reached: this session spent $1.50 of its $1.00 cap";

		const refused = results.begin("req_refused");
		gate.refusal = { spent: 1.5, cap: 1, message };
		results.settle(refused);
		// An abort that wins before dispatch, with no newer refusal, stays aborted.
		const aborted = results.begin("req_aborted");
		results.settle(aborted);
		await flushFrames();
		await flushFrames();

		expect(frames).toEqual([
			{
				type: "prompt_result",
				id: "req_refused",
				agentInvoked: true,
				status: "error",
				error: { message, retryable: false, code: "cost_cap" },
				sessionSettled: true,
			},
			{ type: "prompt_result", id: "req_aborted", agentInvoked: true, status: "aborted", sessionSettled: true },
			{ type: "session_settled" },
		]);
	});
});

describe("reportPromptResult", () => {
	test("completes locally when the prompt resolves without agent work", async () => {
		const { frames, results } = createHarness();
		const trackedPrompt = new RpcExtensionUserMessageTracker().watchPrompt(() => Promise.resolve(false));

		reportPromptResult({
			ticket: results.begin("req_1"),
			prompt: trackedPrompt.prompt,
			results,
			onError: error => {
				throw error;
			},
			hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
		});
		await flushFrames();

		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_1", agentInvoked: false, status: "completed", sessionSettled: true },
		]);
	});

	test("waits for the run when an extension command schedules agent work", async () => {
		const { frames, session, results } = createHarness();
		const extensionUserMessages = new RpcExtensionUserMessageTracker();
		const trackedPrompt = extensionUserMessages.watchPrompt(() => {
			extensionUserMessages.markAgentMessageTask();
			return Promise.resolve(false);
		});

		const ticket = results.begin("req_1");
		session.isStreaming = true;
		reportPromptResult({
			ticket,
			prompt: trackedPrompt.prompt,
			results,
			onError: error => {
				throw error;
			},
			hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
		});
		await flushFrames();
		expect(frames).toEqual([]);

		results.observe(agentStart);
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "stop" })]));
		await flushFrames();
		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_1", agentInvoked: true, status: "completed", sessionSettled: true },
		]);
	});

	test("ignores extension user messages scheduled before the watched prompt", async () => {
		const { frames, results } = createHarness();
		const extensionUserMessages = new RpcExtensionUserMessageTracker();
		extensionUserMessages.markAgentMessageTask();
		const trackedPrompt = extensionUserMessages.watchPrompt(() => Promise.resolve(false));

		reportPromptResult({
			ticket: results.begin("req_1"),
			prompt: trackedPrompt.prompt,
			results,
			onError: error => {
				throw error;
			},
			hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
		});
		await flushFrames();

		expect(frames).toEqual([
			{ type: "prompt_result", id: "req_1", agentInvoked: false, status: "completed", sessionSettled: true },
		]);
	});

	test("prompt_result follows the extension-send outcome", async () => {
		const cases: Array<{
			name: string;
			send: (actions: ExtensionActions) => void;
			session: Record<string, unknown>;
			startsTurn: boolean;
		}> = [
			{
				// `false` means sendCustomMessage provably started no turn (e.g. idle plan-mode fold).
				name: "aside that starts no turn",
				send: actions =>
					actions.sendMessage(
						{ customType: "test", content: "context", display: true, details: "context", attribution: "agent" },
						{ deliverAs: "aside" },
					),
				session: { sendCustomMessage: async () => false },
				startsTurn: false,
			},
			{
				name: "aside that starts a turn",
				send: actions =>
					actions.sendMessage(
						{ customType: "test", content: "context", display: true, details: "context", attribution: "agent" },
						{ deliverAs: "aside" },
					),
				session: { sendCustomMessage: async () => true },
				startsTurn: true,
			},
			{
				name: "sendUserMessage that succeeds",
				send: actions => actions.sendUserMessage("start work"),
				session: { sendUserMessage: async () => {} },
				startsTurn: true,
			},
			{
				name: "sendUserMessage that rejects",
				send: actions => actions.sendUserMessage("start work"),
				session: {
					sendUserMessage: async () => {
						throw new Error("missing model");
					},
				},
				startsTurn: false,
			},
		];

		for (const testCase of cases) {
			let extensionActions: ExtensionActions | undefined;
			const extensionUserMessages = new RpcExtensionUserMessageTracker();
			const session = {
				extensionRunner: {
					initialize: (actions: ExtensionActions) => {
						extensionActions = actions;
					},
					onError: () => {},
					emit: async () => {},
				},
				...testCase.session,
			} as unknown as AgentSession;
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					throw error.error;
				},
				trackAgentInvokingMessage: task => {
					extensionUserMessages.trackAgentMessageTask(task);
				},
			});

			const { frames, results } = createHarness();
			const ticket = results.begin(testCase.name);
			const trackedPrompt = extensionUserMessages.watchPrompt(() => {
				if (!extensionActions) throw new Error("extensions not initialized");
				testCase.send(extensionActions);
				return Promise.resolve(false);
			});
			reportPromptResult({
				ticket,
				prompt: trackedPrompt.prompt,
				results,
				onError: error => {
					throw error;
				},
				hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
				waitForExtensionAgentMessageTasks: trackedPrompt.waitForAgentMessageTasks,
			});
			if (testCase.startsTurn) {
				results.observe(agentStart);
				results.observe(agentEnd([assistant({ stopReason: "stop" })]));
			}
			await flushFrames();

			expect(frames).toEqual([
				{
					type: "prompt_result",
					id: testCase.name,
					agentInvoked: testCase.startsTurn,
					status: "completed",
					sessionSettled: true,
				},
			]);
		}
	});

	test("reports a rejected prompt through onError and a failed prompt_result", async () => {
		const { frames, results } = createHarness();
		const reported: Error[] = [];

		reportPromptResult({
			ticket: results.begin("req_1"),
			prompt: Promise.reject(new Error("No model selected.")),
			results,
			onError: error => reported.push(error),
		});
		await flushFrames();

		expect(reported.map(error => error.message)).toEqual(["No model selected."]);
		expect(frames).toEqual([
			{
				type: "prompt_result",
				id: "req_1",
				agentInvoked: false,
				status: "error",
				sessionSettled: true,
				error: { message: "No model selected.", retryable: false },
			},
		]);
	});
});

describe("initializeExtensions invokingTask rejection safety", () => {
	test("does not crash the process when an extension send starts no turn outside any active prompt scope", async () => {
		let extensionActions: ExtensionActions | undefined;
		const extensionUserMessages = new RpcExtensionUserMessageTracker();
		const session = {
			extensionRunner: {
				initialize: (actions: ExtensionActions) => {
					extensionActions = actions;
				},
				onError: () => {},
				emit: async () => {},
			},
			// Mirrors AgentSession.sendCustomMessage's contract: `false` iff no turn started,
			// e.g. an idle steer superseded by a concurrent turn's preflight generation check.
			sendCustomMessage: async () => false,
		} as unknown as AgentSession;

		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			// Wired exactly like RPC mode: trackAgentInvokingMessage delegates to the tracker,
			// which only attaches a handler to the task while a prompt scope is active
			// (`#activePromptScopes`). No `watchPrompt` call below, so that set is empty.
			trackAgentInvokingMessage: task => {
				extensionUserMessages.trackAgentMessageTask(task);
			},
		});

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			if (!extensionActions) throw new Error("extensions not initialized");
			// No active prompt scope: a controller idle wake calling an extension action
			// directly (not inside an RPC prompt) hits this exact path.
			extensionActions.sendMessage(
				{ customType: "test", content: "context", display: true, details: "context", attribution: "agent" },
				{ deliverAs: "aside" },
			);
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}

		expect(unhandled).toEqual([]);
	});
});

describe("RPC prompt_result for a dropped prompt", () => {
	test.each([
		{
			name: "reports aborted after a plain abort drops a prompt in turn setup",
			dropped: { type: "prompt", id: "P", message: "hold-setup: dropped" },
			abortFirst: true,
			later: { type: "prompt", id: "Q", message: "later" },
		},
		{
			name: "reports aborted when abort_and_prompt drops an earlier prompt in turn setup",
			dropped: { type: "prompt", id: "P", message: "hold-setup: earlier" },
			abortFirst: false,
			later: { type: "abort_and_prompt", id: "N", message: "new" },
		},
		{
			name: "reports aborted when a plain abort drops abort_and_prompt in turn setup",
			dropped: { type: "abort_and_prompt", id: "N", message: "hold-setup: replacement" },
			abortFirst: true,
			later: { type: "prompt", id: "Q", message: "later" },
		},
	] as const)(
		"$name",
		async ({ dropped, abortFirst, later }) => {
			await withRawRpc(async rpc => {
				await rpc.send(dropped);
				await rpc.response(dropped.id);
				await rpc.held("setup held");
				expect(rpc.seen.some(frame => frame.type === "agent_start")).toBe(false);
				if (abortFirst) {
					await rpc.send({ type: "abort", id: "abort" });
					await rpc.response("abort");
				}
				await rpc.send(later);
				await rpc.response(later.id);
				await rpc.until("replacement run to end", () => rpc.seen.some(frame => frame.type === "agent_end"));
				await rpc.finish(dropped.id, later.id);
				expect(rpc.seen.filter(frame => frame.type === "agent_start")).toHaveLength(1);
				expectWireResult(rpc.seen, later.id, "completed");
				expectWireResult(rpc.seen, dropped.id, "aborted");
			});
		},
		45_000,
	);

	test("reports aborted when an abort's queued steer releases a stale input hook", async () => {
		await withRawRpc(async rpc => {
			await rpc.send({ type: "prompt", id: "A", message: "start a long turn" });
			await rpc.until("first agent_start", () => rpc.seen.some(frame => frame.type === "agent_start"));
			await rpc.until("first turn_start", () => rpc.seen.some(frame => frame.type === "turn_start"));
			await rpc.send({ type: "steer", id: "S", message: "queued steer" });
			await rpc.response("S");
			await rpc.send({ type: "prompt", id: "P", message: "hold-input: dropped" });
			await rpc.held("input held");
			expect(rpc.seen.some(frame => frame.type === "response" && frame.id === "P")).toBe(false);
			await rpc.send({ type: "abort", id: "abort" });
			await rpc.response("abort");
			await rpc.until(
				"queued steer's agent_end",
				() => rpc.seen.filter(frame => frame.type === "agent_end").length >= 2,
			);
			await rpc.response("P");
			await rpc.finish("A", "P");
			expect(rpc.seen.filter(frame => frame.type === "agent_start")).toHaveLength(2);
			expect(rpc.seen.filter(frame => frame.type === "agent_end")[1]).toMatchObject({
				messages: expect.arrayContaining([
					expect.objectContaining({ role: "user", content: [{ type: "text", text: "queued steer" }] }),
					expect.objectContaining({ role: "assistant", stopReason: "stop" }),
				]),
			});
			expectWireResult(rpc.seen, "A", "aborted");
			expectWireResult(rpc.seen, "P", "aborted");
		});
	}, 45_000);

	test("reports the cost cap error when turn setup refuses the prompt after a side run", async () => {
		await withRawRpc(async rpc => {
			await rpc.send({ type: "prompt", id: "P", message: "cap-after-run: refused" });
			await rpc.until("side run to end", () => rpc.seen.some(frame => frame.type === "agent_end"));
			await rpc.response("P");
			await rpc.finish("P");
			expect(rpc.seen.filter(frame => frame.type === "agent_start")).toHaveLength(1);
			const start = rpc.seen.findIndex(frame => frame.type === "agent_start");
			const end = rpc.seen.findIndex(frame => frame.type === "agent_end");
			const response = rpc.seen.findIndex(frame => frame.type === "response" && frame.id === "P");
			expect(end).toBeGreaterThan(start);
			expect(response).toBeGreaterThan(end);
			expectWireResult(rpc.seen, "P", "error");
			expect(rpc.seen.find(frame => frame.type === "prompt_result" && frame.id === "P")?.error).toEqual({
				message: "Cost cap reached",
				retryable: false,
				code: "cost_cap",
			});
		});
	}, 45_000);

	test.each([
		{ kind: "plain", message: "dropped" },
		{ kind: "/skill:", message: "/skill:reviewer dropped" },
	])(
		"reports a dropped $kind prompt as aborted when a later prompt hits the cost cap",
		async ({ message }) => {
			await withRawRpc(
				async rpc => {
					await rpc.send({ type: "prompt", id: "P", message });
					await rpc.response("P");
					await rpc.until("setup held", () =>
						rpc.seen.some(frame => frame.type === "notice" && frame.message === "setup held"),
					);
					await rpc.send({ type: "abort", id: "abort" });
					await rpc.response("abort");
					await rpc.send({ type: "prompt", id: "Q", message: "cap-next: refused" });
					await rpc.response("Q");
					await rpc.finish("P", "Q");
					expect(rpc.seen.filter(frame => frame.type === "agent_start")).toHaveLength(0);
					expectWireResult(rpc.seen, "Q", "error");
					expect(rpc.seen.find(frame => frame.type === "prompt_result" && frame.id === "Q")?.error).toMatchObject({
						code: "cost_cap",
					});
					expectWireResult(rpc.seen, "P", "aborted");
				},
				{ holdFirstSetup: true },
			);
		},
		45_000,
	);
});

describe("reportPromptResult with a real AgentSession", () => {
	const harness = useStartupSessionHarness();
	const image: ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };
	const hold = () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		return {
			reached: reached.promise,
			release: release.resolve,
			wait: () => {
				reached.resolve();
				return release.promise;
			},
		};
	};
	function watchedPrompt(session: AgentSession, images?: ImageContent[]) {
		const frames: object[] = [];
		const timeline: string[] = [];
		const reported = Promise.withResolvers<void>();
		const results = new RpcPromptResults(session, frame => {
			frames.push(frame);
			timeline.push(frame.type);
			reported.resolve();
		});
		session.subscribeRunOutcome(event => results.recordOutcome(event));
		session.subscribe(event => {
			if (event.type === "agent_start" || event.type === "agent_end" || event.type === "auto_retry_start") {
				timeline.push(event.type);
			}
			results.observe(event);
		});
		const ack = watchAndReportPromptResult({
			ticket: results.begin("P"),
			startPrompt: (onPromptAdmitted, onPromptClaimed) =>
				session.prompt("racing", { images, onPromptAdmitted, onPromptClaimed, throwOnDrop: true }),
			results,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		}).then(() => {
			frames.push({ type: "response", id: "P" });
		});
		return { frames, timeline, ack, reported: reported.promise };
	}

	test("reports aborted when image preparation finishes after a later run starts", async () => {
		const normalize = hold();
		const laterTurn = hold();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (images?.length) await normalize.wait();
			return images;
		});
		const { session, mock } = harness.create({
			mock: {
				responses: [
					async () => {
						await laterTurn.wait();
						return { content: ["Later"] };
					},
				],
			},
		});
		const watched = watchedPrompt(session, [image]);
		try {
			await withTimeout(normalize.reached, 5_000, "P never reached image normalization");
			await session.abort();
			const later = session.prompt("later");
			await withTimeout(laterTurn.reached, 5_000, "Q never started");
			normalize.release();
			laterTurn.release();
			await later;
			await watched.ack;
			await withTimeout(watched.reported, 5_000, "Missing P result");
			await flushFrames();
			expect(mock.calls).toHaveLength(1);
			expect(watched.frames).toEqual([
				{ type: "response", id: "P" },
				expect.objectContaining({ type: "prompt_result", id: "P", status: "aborted", agentInvoked: true }),
			]);
		} finally {
			normalize.release();
			laterTurn.release();
		}
	}, 30_000);

	test("reports aborted when a waiting prompt outlasts the agent-started run and a later prompt", async () => {
		const firstTurn = Promise.withResolvers<void>();
		const parked = hold();
		const laterTurn = hold();
		const storage = new HeldFileSessionStorage("waiting-prompt-startup", 60_000, () => {});
		await storage.initialize();
		const manager = SessionManager.create(harness.cwd, harness.cwd, storage);
		const { session, agent, mock } = harness.create({
			sessionManager: manager,
			mock: {
				responses: [
					() => {
						firstTurn.resolve();
						return { content: ["Held"], delayMs: 600_000 };
					},
					async () => {
						await laterTurn.wait();
						return { content: ["Later"] };
					},
				],
			},
		});
		storage.arm();
		const receipt = await session.sendStartupMessage({
			customType: "waiting-prompt-startup",
			content: "Startup context for the waiting prompt",
			display: false,
		});
		await storage.started.promise;
		// A raw core run is the autonomous contender. On this base an ordinary
		// prompt sent to an already-streaming agent is busy, not an idle retry;
		// a startup-held host input has not competed for that contender's run.
		const running = agent.prompt("agent-started turn");
		try {
			await withTimeout(firstTurn.promise, 5_000, "The agent never reached its first call");
			const waitForIdle = agent.waitForIdle.bind(agent);
			const firstIdleWait = Promise.withResolvers<void>();
			vi.spyOn(agent, "waitForIdle").mockImplementationOnce(async () => {
				firstIdleWait.resolve();
				await waitForIdle();
				await parked.wait();
			});
			const watched = watchedPrompt(session);
			storage.release();
			await receipt.written;
			await withTimeout(firstIdleWait.promise, 5_000, "P never waited for the agent-started run");
			await session.abort();
			await running;
			await withTimeout(parked.reached, 5_000, "P never reached its post-idle hold");
			const later = session.prompt("later");
			await withTimeout(laterTurn.reached, 5_000, "Q never started");
			parked.release();
			await flushFrames();
			expect(watched.frames).toEqual([]);
			laterTurn.release();
			await later;
			await watched.ack;
			await withTimeout(watched.reported, 5_000, "Missing P result");
			await flushFrames();
			expect(mock.calls).toHaveLength(2);
			expect(watched.frames).toEqual([
				{ type: "response", id: "P" },
				expect.objectContaining({ type: "prompt_result", id: "P", status: "aborted", agentInvoked: true }),
			]);
		} finally {
			parked.release();
			storage.release();
			laterTurn.release();
		}
	}, 45_000);

	test("reports completion only at the retried run's yield", async () => {
		const recovered = hold();
		const { session, mock } = harness.create({
			settings: {
				"retry.enabled": true,
				"retry.baseDelayMs": 5,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			mock: {
				responses: [
					{ throw: "529 overloaded_error: Overloaded" },
					async () => {
						await recovered.wait();
						return { content: ["Recovered"] };
					},
				],
			},
		});
		const watched = watchedPrompt(session);
		try {
			await watched.ack;
			await withTimeout(recovered.reached, 5_000, "The retry never reached the provider");
			await flushFrames();
			expect(watched.frames).toEqual([{ type: "response", id: "P" }]);
			recovered.release();
			await withTimeout(watched.reported, 5_000, "Missing recovered P result");
			await session.waitForIdle();
			await flushFrames();
			expect(mock.calls).toHaveLength(2);
			expect(watched.timeline).toContain("auto_retry_start");
			expect(watched.timeline.slice(-2)).toEqual(["agent_end", "prompt_result"]);
			expect(watched.frames).toEqual([
				{ type: "response", id: "P" },
				{ type: "prompt_result", id: "P", agentInvoked: true, status: "completed", sessionSettled: true },
			]);
		} finally {
			recovered.release();
		}
	}, 30_000);
});

describe("RPC deferred run ownership", () => {
	test("an unrelated run cannot replace a claimed ticket's deferred outcome", async () => {
		const { frames, session, results } = createHarness();
		const message: AgentMessage = { role: "user", content: "Own request", timestamp: 1 };
		const ticket = results.begin("P", true);
		results.observe(agentStart);
		results.observe({ type: "message_start", message });
		results.claimed(ticket, message);
		session.isStreaming = true;
		results.settle(ticket);
		results.recordOutcome(agentEnd([assistant({ stopReason: "error", errorMessage: "Own provider failure" })]));
		await flushFrames();
		expect(frames).toEqual([]);

		results.observe(agentStart);
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "stop" })]));
		await flushFrames();
		expect(frames).toEqual([
			expect.objectContaining({
				type: "prompt_result",
				id: "P",
				agentInvoked: true,
				status: "error",
				error: expect.objectContaining({ message: "Own provider failure" }),
			}),
		]);
	});
});
