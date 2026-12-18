import { afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	type RpcPromptTicket,
	reportPromptResult,
	watchAndReportPromptResult,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { RpcCommand, RpcPromptStatus } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { ExtensionSendQueue } from "../src/extensibility/extensions/send-queue";
import type { ExtensionActions } from "../src/extensibility/extensions/types";
import { initializeExtensions } from "../src/modes/runtime-init";
import { type AgentSession, type AgentSessionEvent, PromptDroppedError } from "../src/session/agent-session";
import type { CostCapRefusal } from "../src/session/cost-gate";
import { USER_INTERRUPT_LABEL } from "../src/session/messages";
import { createDropTestSession, startLater, WAIT_MS } from "./helpers/rpc-prompt-drop";
import { fakeSettleSession } from "./helpers/settle-session";

afterEach(() => {
	vi.restoreAllMocks();
});

/** Prompt results for a fake session whose streaming state the test drives. */
function createHarness(costCapRefusal?: () => CostCapRefusal | undefined) {
	const frames: object[] = [];
	const session = fakeSettleSession();
	const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, { costCapRefusal });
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
		await withTimeout(promise, WAIT_MS, "Result writes did not flush");
	}
}

function assistant(fields: Record<string, unknown> = {}): AgentMessage {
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

function agentEnd(messages: AgentMessage[], isTerminal?: boolean): AgentSessionEvent {
	return { type: "agent_end", messages, ...(isTerminal === undefined ? {} : { isTerminal }) };
}

const agentStart: AgentSessionEvent = { type: "agent_start" };

const interrupt = { reason: USER_INTERRUPT_LABEL };
// The normalization spy holds these bytes before any image decoder sees them.
const image: ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };

type WireFrame = Record<string, unknown>;

type RawRpc = {
	send: (command: RpcCommand) => Promise<void>;
	until: (description: string, done: () => boolean) => Promise<void>;
	response: (id: string) => Promise<void>;
	held: (message: string) => Promise<void>;
	finish: (...ids: string[]) => Promise<void>;
	seen: WireFrame[];
};

async function withRawRpc(run: (rpc: RawRpc) => Promise<void>, { holdFirstSetup = false } = {}): Promise<void> {
	await using dir = await TempDir.create("@omp-rpc-prompt-drop-");
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "fixtures", "prompt-drop-rpc-agent.ts"),
			...(holdFirstSetup ? ["hold-first-setup"] : []),
		],
		{
			cwd: dir.path(),
			env: { ...Bun.env, PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	const seen: WireFrame[] = [];
	const reader = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const read = async () => {
		const next = await reader.next();
		if (next.done) return false;
		if (isRecord(next.value)) seen.push(next.value);
		return true;
	};
	const send = async (command: RpcCommand) => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		await withTimeout(Promise.resolve(child.stdin.flush()), WAIT_MS, `writing ${command.type} ${command.id}`);
	};
	const until = (description: string, done: () => boolean, timeoutMs = WAIT_MS) =>
		withTimeout(
			(async () => {
				while (!done()) {
					if (!(await read())) throw new Error(`RPC output ended while waiting for ${description}`);
				}
			})(),
			timeoutMs,
			`RPC timed out waiting for ${description}`,
		);
	const response = async (id: string) => {
		const find = () => seen.find(frame => frame.type === "response" && frame.id === id);
		await until(`response ${id}`, () => find() !== undefined);
		expect(find()).toMatchObject({ success: true });
	};
	const held = (message: string) =>
		until(message, () =>
			seen.some(
				frame => frame.type === "extension_ui_request" && frame.method === "notify" && frame.message === message,
			),
		);
	const finish = async (...ids: string[]) => {
		await until(`prompt_result for ${ids.join(", ")}`, () =>
			ids.every(id => seen.some(frame => frame.type === "prompt_result" && frame.id === id)),
		);
		// Read through EOF so an extra result after either prompt's yield still fails the row.
		child.stdin.end();
		await withTimeout(
			(async () => {
				while (await read()) {}
			})(),
			WAIT_MS,
			"RPC stdout did not close",
		);
		expect(await withTimeout(child.exited, WAIT_MS, "RPC fixture did not exit")).toBe(0);
	};
	try {
		// Cold Bun child startup loads RPC and extension dependencies before emitting `ready`.
		await until("ready", () => seen.some(frame => frame.type === "ready"), 20_000);
		await run({ send, until, response, held, finish, seen });
	} catch (cause) {
		const trace = seen.map(({ type, id, command, success, status, agentInvoked, message }) => ({
			type,
			id,
			command,
			success,
			status,
			agentInvoked,
			...(type === "extension_ui_request" ? { message } : {}),
		}));
		const message = cause instanceof Error ? cause.message : String(cause);
		throw new Error(`${message}\nRPC frames: ${JSON.stringify(trace)}`, { cause });
	} finally {
		child.kill("SIGKILL");
		await withTimeout(child.exited, WAIT_MS, "RPC fixture did not stop");
	}
}

function expectWireResult(frames: WireFrame[], id: string, status: RpcPromptStatus): void {
	const response = frames.findIndex(frame => frame.type === "response" && frame.id === id);
	const results = frames.filter(frame => frame.type === "prompt_result" && frame.id === id);
	expect(response).toBeGreaterThanOrEqual(0);
	expect(results).toHaveLength(1);
	expect(frames.indexOf(results[0])).toBeGreaterThan(response);
	expect(results[0]).toMatchObject({ status, agentInvoked: true });
}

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
			// After the initial queue poll, the steer must remain queued behind the held model call.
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

					// The fixture releases P's API key hold only after the session reports Q's refusal.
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

function startWatchedPrompt(
	session: AgentSession,
	onDispose: (cleanup: () => void) => void,
	images?: ImageContent[],
	streamingBehavior?: "steer",
) {
	const frames: object[] = [];
	const timeline: string[] = [];
	const reported = Promise.withResolvers<void>();
	const results = new RpcPromptResults(session, frame => {
		frames.push(frame);
		timeline.push(frame.type);
		reported.resolve();
	});
	onDispose(
		session.subscribe(event => {
			if (event.type === "agent_end") {
				timeline.push((event.yielded ?? event.isTerminal !== false) ? "yielded end" : "non-yielded end");
			} else if (event.type === "auto_retry_start") {
				timeline.push(event.type);
			}
			results.observe(event);
		}),
	);
	const ack = watchAndReportPromptResult({
		ticket: results.begin("P"),
		startPrompt: onPromptAdmitted =>
			session.prompt("racing", { images, streamingBehavior, onPromptAdmitted, throwOnDrop: true }),
		results,
		onError: () => {},
		extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
	}).then(() => {
		frames.push({ type: "response", id: "P" });
	});
	return {
		frames,
		timeline,
		ack,
		reported: () => withTimeout(reported.promise, WAIT_MS, "Missing prompt_result for P"),
	};
}

describe("reportPromptResult with a real AgentSession", () => {
	test.each([
		{ name: "reports aborted when image preparation finishes after a later run starts", queue: false },
		{ name: "reports aborted when a queued steer is dropped while preparing its images", queue: true },
	])(
		"$name",
		async ({ queue }) => {
			const firstCall = Promise.withResolvers<void>();
			const responses: MockHandler[] = [
				async () => {
					await laterTurn.wait();
					return { content: ["Later"] };
				},
			];
			if (queue) {
				responses.unshift(() => {
					firstCall.resolve();
					return { content: ["Held"], delayMs: 600_000 };
				});
			}
			await using harness = createDropTestSession(responses);
			const { session, mock } = harness;
			const laterTurn = harness.hold();
			const normalize = harness.hold();
			vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
				if (images?.length) await normalize.wait();
				return images;
			});
			const running = queue ? session.prompt("first") : undefined;
			if (running) {
				await withTimeout(
					Promise.race([firstCall.promise, running]),
					WAIT_MS,
					"The first run never reached its model",
				);
				expect(session.isStreaming).toBe(true);
			}
			const watched = startWatchedPrompt(session, harness.onDispose, [image], queue ? "steer" : undefined);
			await withTimeout(normalize.reached, WAIT_MS, "P never reached image normalization");
			await withTimeout(session.abort(interrupt), WAIT_MS, "Abort did not finish");
			if (running) await withTimeout(running, WAIT_MS, "The first run did not finish");
			const later = await startLater(session);
			normalize.release();
			laterTurn.release();
			await withTimeout(later.done, WAIT_MS, "Q did not finish");
			await withTimeout(watched.ack, WAIT_MS, "P was not acknowledged after the drop");
			await watched.reported();
			await flushFrames();

			expect(mock.calls).toHaveLength(queue ? 2 : 1);
			expect(session.queuedMessageCount).toBe(0);
			expect(watched.frames).toEqual([
				{ type: "response", id: "P" },
				expect.objectContaining({ type: "prompt_result", id: "P", status: "aborted", agentInvoked: true }),
			]);
		},
		30_000,
	);

	test("reports completion only at the retried run's yield", async () => {
		await using harness = createDropTestSession(
			[
				{ throw: "529 overloaded_error: Overloaded" },
				async () => {
					await retry.wait();
					return { content: ["Recovered"] };
				},
			],
			true,
		);
		const { session, mock } = harness;
		const retry = harness.hold();
		const watched = startWatchedPrompt(session, harness.onDispose);
		await withTimeout(watched.ack, WAIT_MS, "Retrying prompt was not acknowledged");
		// The retry need not emit an intermediate agent_end. Hold the retried
		// model call open to check that the failed attempt reported nothing.
		await withTimeout(retry.reached, WAIT_MS, "The retried model call did not start");
		await flushFrames();
		expect(watched.timeline).toContain("auto_retry_start");
		expect(watched.frames).toEqual([{ type: "response", id: "P" }]);

		retry.release();
		await watched.reported();
		await withTimeout(session.waitForIdle(), WAIT_MS, "The retry did not finish");
		await flushFrames();

		expect(mock.calls).toHaveLength(2);
		expect(watched.timeline.slice(-2)).toEqual(["yielded end", "prompt_result"]);
		expect(watched.frames).toEqual([
			{ type: "response", id: "P" },
			{ type: "prompt_result", id: "P", status: "completed", agentInvoked: true, sessionSettled: true },
		]);
	}, 30_000);
});

function outcome(id: string, status = "completed", fields: object = {}) {
	return { type: "prompt_result", id, agentInvoked: true, status, sessionSettled: true, ...fields };
}

describe("RpcPromptResults", () => {
	test("waits to report a joined steer until a yield leaves no steers queued", async () => {
		const { frames, session, results } = createHarness();
		session.isStreaming = true;
		session.queuedMessageCount = 1;
		results.settle(results.begin("P"));
		frames.push({ type: "response", id: "P" });

		results.observe({ type: "agent_end", messages: [assistant({})], isTerminal: false, yielded: true });
		await flushFrames();
		expect(frames).toEqual([{ type: "response", id: "P" }]);

		session.queuedMessageCount = 0;
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		expect(frames).toEqual([
			{ type: "response", id: "P" },
			{ type: "prompt_result", id: "P", status: "aborted", agentInvoked: true, sessionSettled: true },
		]);
	});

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
					errorMessage: "400 invalid_request_error: messages.0: bad block",
					errorDisplayMessage:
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

	// A cyber_policy refusal relayed as a gateway 5xx reads as transient by status; a client that
	// resubmits it sends the refused content again. Synthetic refusal text only.
	test("reports a cyber_policy refusal as not retryable, with its code, whatever its status", async () => {
		const { frames, session, results } = createHarness();
		// Still streaming when the result is written, as a run's own error is reported.
		session.isStreaming = true;
		results.settle(results.begin("req_cyber"));
		results.observe(
			agentEnd([
				assistant({
					stopReason: "error",
					errorStatus: 503,
					errorMessage: "503 cyber_policy: This content was flagged for possible cybersecurity risk.",
				}),
			]),
		);
		await flushFrames();

		expect(frames).toEqual([
			{
				type: "prompt_result",
				id: "req_cyber",
				agentInvoked: true,
				status: "error",
				sessionSettled: false,
				error: {
					message: "503 cyber_policy: This content was flagged for possible cybersecurity risk.",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					httpStatus: 503,
					retryable: false,
					code: "cyber_policy",
				},
			},
		]);
	});

	// A call a model-call guard held sent nothing: its reply is no refusal, even when the guard's reason carries the
	// code, so the result names no `cyber_policy` code. The control is the same text from a provider.
	test.each([
		{ name: "a held call's reply names no refusal code", held: true },
		{ name: "the same text from a provider is the refusal (control)", held: false },
	])("$name", async ({ held }) => {
		const { frames, session, results } = createHarness();
		session.isStreaming = true;
		results.settle(results.begin("req_held"));
		const errorMessage = "held after an earlier failure (code=cyber_policy)";
		results.observe(
			agentEnd([assistant({ stopReason: "error", errorMessage, ...(held ? { heldByModelCallGuard: true } : {}) })]),
		);
		await flushFrames();

		const frame = frames[0] as { error?: { code?: string; retryable?: boolean } };
		expect({ code: frame.error?.code, retryable: frame.error?.retryable }).toEqual(
			held ? { code: undefined, retryable: false } : { code: "cyber_policy", retryable: false },
		);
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
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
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

	test.each<[string, (results: RpcPromptResults, ticket: RpcPromptTicket) => void, object]>([
		["pre-dispatch drop", (results, ticket) => results.settle(ticket), outcome("req_second", "aborted")],
		[
			"local completion",
			(results, ticket) => results.completeLocal(ticket),
			outcome("req_second", "completed", { agentInvoked: false }),
		],
		[
			"failure",
			(results, ticket) => results.fail(ticket, "validation failed"),
			outcome("req_second", "error", {
				agentInvoked: false,
				error: { message: "validation failed", retryable: false },
			}),
		],
	])(
		"prompt_result reading sessionSettled: false opens the stretch so a subsequent %s settles",
		async (_exit, exit, expected) => {
			const { frames, session } = createHarness();
			const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
			const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
				sessionSettled: () => watcher.isSettled(),
				settledWithoutRun: () => void watcher.check(),
			});

			const first = results.begin("req_first");
			const second = results.begin("req_second");
			session.hasAdmittedSubmission = true;
			results.settle(first);
			await flushFrames();
			await flushFrames();
			expect(frames).toEqual([outcome("req_first", "aborted", { sessionSettled: false })]);

			session.hasAdmittedSubmission = false;
			exit(results, second);
			await flushFrames();
			await flushFrames();
			expect(frames).toEqual([
				outcome("req_first", "aborted", { sessionSettled: false }),
				expected,
				{ type: "session_settled" },
			]);
		},
	);

	// Guard: with no agent_start and no not-settled answer, no-run exits emit no session_settled.
	test("guard: pre-dispatch drop, local completion, and failure write no session_settled when never unsettled", async () => {
		const { frames, session } = createHarness();
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
			sessionSettled: () => watcher.isSettled(),
			settledWithoutRun: () => void watcher.check(),
		});

		results.settle(results.begin("req_drop"));
		results.completeLocal(results.begin("req_local"));
		results.fail(results.begin("req_fail"), "boom");
		await flushFrames();
		await flushFrames();
		expect(frames).toEqual([
			outcome("req_drop", "aborted"),
			outcome("req_local", "completed", { agentInvoked: false }),
			outcome("req_fail", "error", { agentInvoked: false, error: { message: "boom", retryable: false } }),
		]);
	});
});

describe("reportPromptResult", () => {
	test("reports a prompt's own cost refusal before an unrelated run yields", async () => {
		const { frames, session, results } = createHarness();
		const refusal: CostCapRefusal = { spent: 1.5, cap: 1, message: "Cost cap reached before dispatch" };
		const prompt = Promise.withResolvers<boolean>();
		const onError = vi.fn();
		reportPromptResult({ ticket: results.begin("P"), prompt: prompt.promise, results, onError });
		frames.push({ type: "response", id: "P" });
		session.isStreaming = true;
		results.observe(agentStart);
		prompt.reject(new PromptDroppedError(refusal));
		await flushFrames();
		const frameCountBeforeYield = frames.length;

		session.isStreaming = false;
		results.observe(agentEnd([assistant({})]));
		await flushFrames();

		expect({ frames, frameCountBeforeYield, onErrorCalls: onError.mock.calls.length }).toEqual({
			frames: [
				{ type: "response", id: "P" },
				{
					type: "prompt_result",
					id: "P",
					status: "error",
					agentInvoked: true,
					sessionSettled: false,
					error: { message: refusal.message, retryable: false, code: "cost_cap" },
				},
			],
			frameCountBeforeYield: 2,
			onErrorCalls: 0,
		});
	});

	test("reports aborted even after another prompt records a cost refusal", async () => {
		const gate: { refusal?: CostCapRefusal } = {};
		const { frames, results } = createHarness(() => gate.refusal);
		const ticket = results.begin("P");
		gate.refusal = { spent: 1.5, cap: 1, message: "Another prompt exceeded the cost cap" };
		reportPromptResult({ ticket, prompt: Promise.reject(new PromptDroppedError()), results, onError: () => {} });
		frames.push({ type: "response", id: "P" });
		await flushFrames();

		expect(frames).toEqual([
			{ type: "response", id: "P" },
			{ type: "prompt_result", id: "P", status: "aborted", agentInvoked: true, sessionSettled: true },
		]);
	});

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
				getAgentId: () => undefined,
				extensionRunner: {
					initialize: (actions: ExtensionActions) => {
						extensionActions = actions;
					},
					onError: () => {},
					emit: async () => {},
					sends: new ExtensionSendQueue(),
				},
				discoverStartupSkillPaths: async () => {},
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

describe("initializeExtensions markAgentInvokingMessage", () => {
	test("marks triggerTurn extension custom messages as agent work", async () => {
		let extensionActions: ExtensionActions | undefined;
		let markCount = 0;
		let sentOptions: { triggerTurn?: boolean } | undefined;
		const session = {
			getAgentId: () => undefined,
			extensionRunner: {
				initialize: (actions: ExtensionActions) => {
					extensionActions = actions;
				},
				onError: () => {},
				emit: async () => {},
				sends: new ExtensionSendQueue(),
			},
			discoverStartupSkillPaths: async () => {},
			sendCustomMessage: async (_message: unknown, options?: { triggerTurn?: boolean }) => {
				sentOptions = options;
				return true;
			},
		} as unknown as AgentSession;

		await initializeExtensions(session, {
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw error.error;
			},
			markAgentInvokingMessage: () => {
				markCount += 1;
			},
		});
		extensionActions?.sendMessage(
			{
				customType: "test",
				content: "context",
				display: true,
				details: "context",
				attribution: "user",
			},
			{ triggerTurn: true },
		);
		// markAgentInvokingMessage now fires off the tracked send's resolution (gated on the
		// boolean result) rather than synchronously, so let it settle.
		await Promise.resolve();
		await Promise.resolve();

		expect(markCount).toBe(1);
		expect(sentOptions).toEqual({ triggerTurn: true });
	});
});

describe("initializeExtensions invokingTask rejection safety", () => {
	test("does not crash the process when an extension send starts no turn outside any active prompt scope", async () => {
		let extensionActions: ExtensionActions | undefined;
		const extensionUserMessages = new RpcExtensionUserMessageTracker();
		const session = {
			getAgentId: () => undefined,
			extensionRunner: {
				initialize: (actions: ExtensionActions) => {
					extensionActions = actions;
				},
				onError: () => {},
				emit: async () => {},
				sends: new ExtensionSendQueue(),
			},
			discoverStartupSkillPaths: async () => {},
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

describe("RpcPromptResults with input left queued", () => {
	const userMessage = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 0 });

	/** Prompt results over a fake steer/follow-up queue, with a real settle watcher behind `settledWithoutRun`. */
	function createQueueHarness() {
		const frames: object[] = [];
		const queue = new Set<AgentMessage>();
		const session = fakeSettleSession();
		Object.defineProperty(session, "queuedMessageCount", { get: () => queue.size });
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
			isQueued: (message: AgentMessage) => queue.has(message),
			settledWithoutRun: () => void watcher.check(),
		});
		return {
			frames,
			session,
			queue,
			watcher,
			results,
			/** Feeds an event to the prompt results, then to the watcher, as RPC mode does. */
			observe: (event: AgentSessionEvent) => {
				results.observe(event);
				watcher.observe(event);
			},
			/** Opens ticket `id` for a prompt that pushed its message onto the queue, as `onPromptQueued` reports. */
			queuePrompt: (id: string) => {
				const ticket = results.begin(id);
				const message = userMessage(`${id}'s message`);
				queue.add(message);
				results.queued(ticket, [message]);
				return { ticket, message };
			},
		};
	}

	test.each([
		["reports an own run's abort at that run's yield while a follow-up stays queued", false],
		["never gives an own-run prompt the outcome of the later run that drains the queue", true],
	] as const)("%s", async (_name, laterRun) => {
		const { frames, queue, results } = createQueueHarness();
		const ticket = results.begin("P");
		results.observe(agentStart);
		// The abort holds a follow-up queued during P's run, and P's prompt resolves before that run's agent_end.
		const followUp = userMessage("keep me queued");
		queue.add(followUp);
		results.settle(ticket);
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		if (laterRun) {
			queue.delete(followUp);
			results.observe(agentStart);
			results.observe(agentEnd([assistant()]));
			await flushFrames();
		}
		expect(frames).toEqual([outcome("P", "aborted", { sessionSettled: false })]);
	});

	test("writes an own run's prompt_result before the session_settled that closes its stretch", async () => {
		const { frames, queue, results, watcher, observe } = createQueueHarness();
		const ticket = results.begin("P");
		observe(agentStart);
		const followUp = userMessage("keep me queued");
		queue.add(followUp);
		results.settle(ticket);
		observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		await flushFrames();
		// The host removes the held follow-up, which leaves nothing to run.
		queue.delete(followUp);
		void watcher.check();
		await flushFrames();
		await flushFrames();
		expect(frames).toEqual([outcome("P", "aborted", { sessionSettled: false }), { type: "session_settled" }]);
	});

	// A regression reports the prompt for a run that never read its message, or holds it behind other input.
	test.each([
		["waits at a yield while its own message stays queued", false],
		["reports the first yield after its message left the queue, while other input stays queued", true],
	] as const)("a prompt queued into a live run %s", async (_name, taken) => {
		const { frames, session, queue, results, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		const { ticket, message } = queuePrompt("Q");
		results.settle(ticket);
		if (taken) queue.delete(message);
		queue.add(userMessage("queued later"));
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		expect(frames).toEqual(taken ? [outcome("Q", "aborted", { sessionSettled: false })] : []);
	});

	test("withdraw reports a queued prompt the host takes back as aborted, before session_settled", async () => {
		const { frames, session, queue, results, observe, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		observe(agentStart);
		const { ticket, message } = queuePrompt("Q");
		results.settle(ticket);
		// An abort ends the run and holds the message.
		session.isStreaming = false;
		observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		await flushFrames();
		expect(frames).toEqual([]);

		expect(results.withdraw(() => queue.delete(message))).toBe(true);
		await flushFrames();
		await flushFrames();
		expect(frames).toEqual([outcome("Q", "aborted"), { type: "session_settled" }]);
	});

	test("withdraw leaves a prompt whose message the run already took to report that run", async () => {
		const { frames, session, queue, results, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		const { ticket, message } = queuePrompt("Q");
		results.settle(ticket);
		const other = userMessage("queued later");
		queue.add(other);
		// The run takes Q's message, then the host removes the other one.
		queue.delete(message);
		results.withdraw(() => queue.delete(other));
		await flushFrames();
		expect(frames).toEqual([]);

		session.isStreaming = false;
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("Q")]);
	});

	test("withdraw before the prompt settles reports it once", async () => {
		const { frames, session, queue, results, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		const { ticket, message } = queuePrompt("Q");
		// The host takes the message back before the prompt's own promise settles.
		results.withdraw(() => queue.delete(message));
		results.settle(ticket);
		await flushFrames();
		session.isStreaming = false;
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("Q", "aborted", { sessionSettled: false })]);
	});

	test("a queued prompt settled on an idle session waits while its message stays queued", async () => {
		// A regression reports it aborted at once, and its message then runs with no prompt_result.
		const { frames, session, queue, results, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		const { ticket, message } = queuePrompt("Q");
		// An abort ends the live run and holds the message before the prompt's promise settles.
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		results.settle(ticket);
		await flushFrames();
		expect(frames).toEqual([]);

		// The held message runs later; that run is the prompt's outcome.
		queue.delete(message);
		results.observe(agentStart);
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("Q")]);
	});

	test("a joined prompt waits for the queue to drain across a later run that leaves input queued", async () => {
		// A regression gives it the outcome of a later run that never read the input it joined.
		const { frames, session, queue, results } = createQueueHarness();
		session.isStreaming = true;
		results.observe(agentStart);
		const ticket = results.begin("J");
		// J's extension command queues a follow-up into live run A; J records no message of its own.
		const followUp = userMessage("extension follow-up");
		queue.add(followUp);
		results.settle(ticket);
		// An abort ends run A and holds the follow-up; run B starts and aborts while it stays queued.
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		expect(frames).toEqual([]);

		// Run C reads the follow-up; its yield is J's outcome.
		queue.delete(followUp);
		results.observe(agentStart);
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("J")]);
	});
});
