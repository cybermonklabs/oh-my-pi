/**
 * A caller's turn the usage check refuses under the `fail-closed` reserve policy: the session serves GPT, whose plan
 * is at its reserve. The turn ends as a run no route may serve ends (the deployed release, 0f5a4af0): the run starts,
 * records the prompt, and ends before any request with the stop `no_route` (not retryable, naming GPT) on `agent_end`,
 * and the `model-router` error notice gives the stop's reason. Each row sends one turn on a fresh session and reads
 * what its owner sees: `prompt()`'s settlement; interactive submit and what the event controller shows; text and JSON
 * print mode; the RPC `prompt_result`, and the frames real RPC mode writes for the command's id. A message sent to
 * start a turn, and a user's idle aside, end the same way, and the send rejects with the stop; a resume's continuation
 * ends the same way. The refused run records input queued while the turn was set up, and no judge reads it; a `/new`
 * that cuts that run leaves the next session's queued input to its usage check. The turn's setup sends no side
 * request, and the session file holds the prompt. An automatic turn (an agent's idle aside, which asks for none) the
 * check refuses still starts no run.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	watchAndReportPromptResult,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AutoParallelCoordinator } from "@oh-my-pi/pi-coding-agent/session/auto-parallel";
import { ModelControls } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { PrewalkCoordinator } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as telemetryExport from "@oh-my-pi/pi-coding-agent/telemetry-export";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ImageDescriptions } from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import {
	GPT_ROUTE,
	type RouteStopShape,
	type RowSession,
	type RowSessionOptions,
	routesOf,
	settle,
	stopOfEvent,
	useRouteRows,
} from "./helpers/model-route-rows";
import { thinkingTracker, useEventControllerEnv } from "./helpers/t-coding-agen-1";

const rows = useRouteRows({ name: "model-route-usage-refusal" });

const ANSWER = "ANSWER-OF-A-SENT-REQUEST";
const OK: MockResponse = { content: [ANSWER] };
const PROMPT = "A prompt the usage check refuses";
const FAIL_CLOSED = {
	"retry.usageAwareFallback": true,
	"retry.usageReservePolicy": "fail-closed",
	"retry.modelFallback": true,
	"retry.fallbackChains": {},
};
const REASON = `Usage preflight blocked: reserve reached for ${GPT_ROUTE}; reserve policy is fail-closed.`;
const STOP: RouteStopShape = {
	code: "no_route",
	retryable: false,
	route: GPT_ROUTE,
	retryAtMs: undefined,
	reason: REASON,
};

/** The usage each check reads, and what runs at each check (`onCheck`) and at each of GPT's (`onGptCheck`). */
interface Usage {
	gpt: "reserve" | "healthy";
	onCheck?: () => void;
	onGptCheck?: () => void;
}

/** GPT's plan reads `usage.gpt` at each check, after `onGptCheck`; every other plan is healthy. */
function gptUsage(): Usage {
	const usage: Usage = { gpt: "reserve" };
	vi.spyOn(rows.authStorage.health, "model").mockImplementation(async provider => {
		usage.onCheck?.();
		if (provider === "openai") usage.onGptCheck?.();
		const state = provider === "openai" ? usage.gpt : "healthy";
		return { state, accounts: [{ credentialId: 1, credentialType: "oauth", selected: true, state }] };
	});
	return usage;
}

/** A row session with each event it emitted, its `model-router` notices and its run count. */
interface RefusalSession extends RowSession {
	events: AgentSessionEvent[];
	notices: Array<{ level: string; message: string }>;
	starts: () => number;
}

function startSession(options?: Pick<RowSessionOptions, "extra" | "sessionManager">): RefusalSession {
	const session = rows.session({ model: rows.gpt, answer: () => OK, settings: FAIL_CLOSED, ...options });
	const events: AgentSessionEvent[] = [];
	const notices: RefusalSession["notices"] = [];
	let starts = 0;
	session.live.subscribe(event => {
		events.push(event);
		if (event.type === "agent_start") starts++;
		if (event.type === "notice" && event.source === "model-router") {
			notices.push({ level: event.level, message: event.message });
		}
	});
	return { ...session, events, notices, starts: () => starts };
}

/** What the session did and holds once the turn settled. */
function facts(session: RefusalSession) {
	const holdsPrompt = (messages: readonly { role: string; content?: unknown }[]) =>
		messages.some(
			message =>
				(message.role === "user" || message.role === "custom") && JSON.stringify(message.content).includes(PROMPT),
		);
	return {
		requests: routesOf(session.requests),
		starts: session.starts(),
		stops: session.stops,
		notices: session.notices,
		keptInState: holdsPrompt(session.live.messages),
		keptInSessionContext: holdsPrompt(session.sessionManager.buildSessionContext().messages),
	};
}

/** The facts of a turn that ended as a run no route may serve: one run, the stop, its notice, the prompt kept. */
const REFUSED_RUN = {
	requests: [],
	starts: 1,
	stops: [STOP],
	notices: [{ level: "error", message: REASON }],
	keptInState: true,
	keptInSessionContext: true,
};

/** What interactive mode's event controller shows for `events`. */
async function shownFor(events: readonly AgentSessionEvent[]) {
	const ctx = createInteractiveModeContext(Object.assign(thinkingTracker(), { session: { isStreaming: false } }));
	const shown: string[] = [];
	for (const surface of ["showPinnedError", "showError", "showWarning", "showStatus"] as const) {
		vi.spyOn(ctx, surface).mockImplementation(((text: unknown) => {
			shown.push(`${surface}: ${String(text)}`);
		}) as never);
	}
	const controller = new EventController(ctx);
	const failures: string[] = [];
	for (const event of events) {
		try {
			await controller.handleEvent(event);
		} catch (error) {
			failures.push(`${event.type}: ${String(error)}`);
		}
	}
	// The transcript rows the controller drew for user messages.
	const added = ctx.addMessageToChat as unknown as { mock: { calls: Array<[{ role: string }]> } };
	const userRows = added.mock.calls
		.filter(([message]) => message.role === "user")
		.map(([message]) => JSON.stringify(message));
	return { shown, failures, userRows };
}

/** Runs print mode on `live` with `PROMPT`, capturing stdout and stderr. */
async function printRun(live: AgentSession, mode: "text" | "json") {
	vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
	const stdout: string[] = [];
	const stderr: string[] = [];
	const capture = (into: string[], args: unknown[]): boolean => {
		into.push(String(args[0]));
		// Print mode waits on each stdout write's callback before it returns.
		const callback = args.at(-1);
		if (typeof callback === "function") callback();
		return true;
	};
	const out = vi
		.spyOn(process.stdout, "write")
		.mockImplementation(((...args: unknown[]) => capture(stdout, args)) as never);
	const err = vi
		.spyOn(process.stderr, "write")
		.mockImplementation(((...args: unknown[]) => capture(stderr, args)) as never);
	let exit: { value?: number; error?: unknown };
	try {
		exit = await settle(runPrintMode(live, { mode, initialMessage: PROMPT }));
	} finally {
		out.mockRestore();
		err.mockRestore();
	}
	return { exit, stdout, stderr };
}

describe("a caller's turn the fail-closed usage check refuses", () => {
	useEventControllerEnv();

	it("control: with GPT healthy, prompt() sends one request and keeps the prompt", async () => {
		const usage = gptUsage();
		usage.gpt = "healthy";
		const session = startSession();
		expect(await settle(session.live.prompt(PROMPT))).toEqual({ value: true });
		await session.live.waitForIdle();
		expect(facts(session)).toMatchObject({ requests: [GPT_ROUTE], starts: 1, notices: [], keptInState: true });
	}, 20_000);

	it("prompt() resolves; the run records the prompt and ends with the no_route stop and the model-router notice", async () => {
		gptUsage();
		const session = startSession();
		const outcome = await settle(session.live.prompt(PROMPT));
		await session.live.waitForIdle();
		expect({ outcome, ...facts(session) }).toEqual({ outcome: { value: true }, ...REFUSED_RUN });
	}, 20_000);

	it("interactive submit: the owner sees the reason in the model-router notice, and the prompt stays in the transcript", async () => {
		gptUsage();
		const session = startSession();
		const mode = {
			markPendingSubmissionStarted: vi.fn(() => true),
			finishPendingSubmission: vi.fn(),
			showError: vi.fn(),
			checkShutdownRequested: vi.fn(async () => {}),
			skillCommands: new Map(),
			optimisticSkillMessagePending: false,
			renderOptimisticSkillMessage: vi.fn(),
			clearOptimisticSkillMessage: vi.fn(),
			restoreDroppedPrompt: vi.fn(),
		};
		await submitInteractiveInput(mode, session.live, {
			text: PROMPT,
			images: undefined,
			cancelled: false,
			started: false,
		});
		await session.live.waitForIdle();
		const { shown, failures, userRows } = await shownFor(session.events);
		expect(facts(session)).toEqual(REFUSED_RUN);
		expect({
			submitErrors: mode.showError.mock.calls,
			dropped: mode.restoreDroppedPrompt.mock.calls.length,
		}).toEqual({ submitErrors: [], dropped: 0 });
		expect(failures).toEqual([]);
		expect(shown).toContain(`showError: model-router: ${REASON}`);
		expect(userRows.filter(row => row.includes(PROMPT))).toHaveLength(1);
	}, 20_000);

	it("text print mode: omp -p writes the reason to stderr once, prints no answer and exits 1", async () => {
		gptUsage();
		const session = startSession();
		const print = await printRun(session.live, "text");
		expect({ exit: print.exit, stdout: print.stdout.join("") }).toEqual({ exit: { value: 1 }, stdout: "" });
		expect(print.stderr.join("").split(REASON)).toHaveLength(2);
		expect(facts(session)).toMatchObject({ requests: [], starts: 1, stops: [STOP] });
	}, 20_000);

	it("JSON print mode: the stream carries the notice, the recorded prompt and the agent_end with the stop, and exits 1", async () => {
		gptUsage();
		const session = startSession();
		const print = await printRun(session.live, "json");
		const lines = print.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(print.exit).toEqual({ value: 1 });
		expect(lines.filter(line => line.type === "notice")).toEqual([
			expect.objectContaining({ level: "error", message: REASON, source: "model-router" }),
		]);
		expect(lines.filter(line => line.type === "agent_start")).toHaveLength(1);
		expect(lines.some(line => line.type === "message_end" && JSON.stringify(line.message).includes(PROMPT))).toBe(
			true,
		);
		expect(lines.filter(line => line.type === "agent_end").map(stopOfEvent)).toEqual([STOP]);
		expect(facts(session).requests).toEqual([]);
	}, 20_000);

	it("RPC prompt_result: an error naming no_route and GPT, with the agent invoked, and no second error for the command", async () => {
		gptUsage();
		const session = startSession();
		const frames: object[] = [];
		const reported = Promise.withResolvers<void>();
		const results = new RpcPromptResults(session.live, frame => {
			frames.push(frame);
			reported.resolve();
		});
		const unsubscribe = session.live.subscribe(event => results.observe(event));
		const errors: string[] = [];
		try {
			await watchAndReportPromptResult({
				ticket: results.begin("usage-refusal"),
				startPrompt: (onPromptAdmitted, onRunClaim) =>
					session.live.prompt(PROMPT, { onPromptAdmitted, onRunClaim, throwOnDrop: true, origin: "outside" }),
				results,
				onError: error => errors.push(error.message),
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			});
			await withTimeout(reported.promise, 10_000, "No prompt_result");
			await session.live.waitForIdle();
		} finally {
			unsubscribe();
		}
		expect({ frames, errors }).toEqual({
			frames: [
				{
					type: "prompt_result",
					id: "usage-refusal",
					agentInvoked: true,
					status: "error",
					sessionSettled: expect.any(Boolean),
					error: { message: REASON, retryable: false, code: "no_route", route: GPT_ROUTE },
				},
			],
			errors: [],
		});
		expect(facts(session)).toEqual(REFUSED_RUN);
	}, 20_000);

	const TRIGGERED: ReadonlyArray<{
		name: string;
		message: { display: boolean; attribution: "user" | "agent" };
		options: { triggerTurn: true; deliverAs?: "aside" | "nextTurn" };
	}> = [
		{ name: "a user's message", message: { display: true, attribution: "user" }, options: { triggerTurn: true } },
		{
			name: "a user's hidden message",
			message: { display: false, attribution: "user" },
			options: { triggerTurn: true },
		},
		{ name: "an agent's message", message: { display: true, attribution: "agent" }, options: { triggerTurn: true } },
		{
			name: "an agent's aside",
			message: { display: true, attribution: "agent" },
			options: { triggerTurn: true, deliverAs: "aside" },
		},
		{
			name: "an agent's next-turn message",
			message: { display: false, attribution: "agent" },
			options: { triggerTurn: true, deliverAs: "nextTurn" },
		},
	];
	for (const row of TRIGGERED) {
		it(`${row.name} sent to start a turn ends the same way, and the send rejects with the stop`, async () => {
			gptUsage();
			const session = startSession();
			const sent = await settle(
				session.live.sendCustomMessage({ customType: "relayed", content: PROMPT, ...row.message }, row.options),
			);
			await session.live.waitForIdle();
			expect(sent.error).toBeInstanceOf(Error);
			expect(stopOfEvent(sent.error as object)).toEqual(STOP);
			expect(facts(session)).toEqual(REFUSED_RUN);
		}, 20_000);
	}

	/** A session with an extension's `pi`, wired as print and RPC wire it, and the send failures the host reports. */
	async function startExtensionSession() {
		let pi: ExtensionAPI | undefined;
		const sessionManager = SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				pi = api;
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"test-extension",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, rows.registry);
		const session = startSession({ sessionManager, extra: { extensionRunner } });
		const reported: string[] = [];
		await initializeExtensions(session.live, {
			reportSendError: (_action, error) => reported.push(error.message),
			reportRuntimeError: error => reported.push(error.error),
		});
		return { pi: pi!, session, reported };
	}
	const CARD = { customType: "relayed", content: PROMPT, display: true, attribution: "agent" } as const;

	it("an extension's pi.sendMessage that asks for a turn resolves: the session holds the message, and agent_end carries the stop", async () => {
		gptUsage();
		const { pi, session, reported } = await startExtensionSession();
		const sent = await settle(pi.sendMessage(CARD, { triggerTurn: true }));
		await session.live.waitForIdle();
		// The promise says whether the session holds the message, not whether a model answered it (implementer ruling
		// 285, 31 December): the refused run recorded the message, so it resolves, and the host reports no failed send.
		expect(sent).toEqual({ value: undefined });
		expect(reported).toEqual([]);
		expect(facts(session)).toEqual(REFUSED_RUN);
	}, 20_000);

	it("control: an extension's idle aside, which asks for no turn, is refused before any run: pi.sendMessage rejects as before", async () => {
		gptUsage();
		const { pi, session, reported } = await startExtensionSession();
		const sent = await settle(pi.sendMessage(CARD, { deliverAs: "aside" }));
		await session.live.waitForIdle();
		expect(String(sent.error)).toContain(REASON);
		expect(reported).toEqual([REASON]);
		expect(facts(session)).toMatchObject({ requests: [], starts: 0, stops: [], notices: [] });
	}, 20_000);

	it("control: an agent's idle aside, which asks for no turn, is refused before any run, with no notice, and is kept", async () => {
		gptUsage();
		const session = startSession();
		const sent = await settle(
			session.live.sendCustomMessage(
				{ customType: "test-wake", content: PROMPT, display: true, attribution: "agent" },
				{ deliverAs: "aside" },
			),
		);
		await session.live.waitForIdle();
		expect(String(sent.error)).toContain(REASON);
		expect(facts(session)).toMatchObject({
			requests: [],
			starts: 0,
			stops: [],
			notices: [],
			keptInSessionContext: true,
		});
	}, 20_000);

	it("a user's idle aside, which asks for no turn, is a caller's turn: it ends the same way, and the send rejects with the stop", async () => {
		gptUsage();
		const session = startSession();
		const sent = await settle(
			session.live.sendCustomMessage(
				{ customType: "relayed", content: PROMPT, display: true, attribution: "user" },
				{ deliverAs: "aside" },
			),
		);
		await session.live.waitForIdle();
		expect(sent.error).toBeInstanceOf(Error);
		expect(stopOfEvent(sent.error as object)).toEqual(STOP);
		expect(facts(session)).toEqual(REFUSED_RUN);
	}, 20_000);

	it("a resume of an unanswered prompt ends the same way: its continuation's run ends with the stop and the notice", async () => {
		gptUsage();
		const session = startSession();
		session.live.agent.replaceMessages([{ role: "user", content: [{ type: "text", text: PROMPT }], timestamp: 1 }]);
		expect(await settle(session.live.resume())).toEqual({ value: undefined });
		await vi.waitFor(() => expect(session.stops).toHaveLength(1), { timeout: 5_000 });
		await session.live.waitForIdle();
		expect(facts(session)).toMatchObject({
			requests: [],
			starts: 1,
			stops: [STOP],
			notices: [{ level: "error", message: REASON }],
		});
		// The unanswered prompt runs again as is: no continue directive joined it.
		expect(session.live.messages.filter(message => message.role === "user")).toHaveLength(1);
	}, 20_000);

	it("input queued while the refused prompt was set up is recorded by its run, which still ends with the stop", async () => {
		const usage = gptUsage();
		const session = startSession();
		const STEER = "A steer queued during the usage check";
		let queued = false;
		usage.onGptCheck = () => {
			if (queued) return;
			queued = true;
			session.live.agent.steer({ role: "user", content: [{ type: "text", text: STEER }], timestamp: 2 });
		};
		expect(await settle(session.live.prompt(PROMPT))).toEqual({ value: true });
		await session.live.waitForIdle();
		expect(queued).toBe(true);
		expect(facts(session)).toEqual(REFUSED_RUN);
		expect(JSON.stringify(session.sessionManager.buildSessionContext().messages).split(STEER)).toHaveLength(2);
		expect(session.live.agent.hasQueuedMessages()).toBe(false);
	}, 20_000);

	it("a follow-up queued while the refused prompt was set up goes to no judge: the run records it with the stop", async () => {
		const usage = gptUsage();
		const session = startSession();
		const FOLLOW_UP = "A follow-up queued during the usage check";
		const prewalkJudge = vi.spyOn(PrewalkCoordinator.prototype, "classifyAuto");
		const parallelJudge = vi.spyOn(AutoParallelCoordinator.prototype, "start");
		let queued = false;
		usage.onGptCheck = () => {
			if (queued) return;
			queued = true;
			session.live.agent.followUp({ role: "user", content: [{ type: "text", text: FOLLOW_UP }], timestamp: 2 });
		};
		expect(await settle(session.live.prompt(PROMPT))).toEqual({ value: true });
		await session.live.waitForIdle();
		expect(queued).toBe(true);
		expect(facts(session)).toEqual(REFUSED_RUN);
		// The run took the follow-up: the session holds it once, and nothing waits in the queue.
		expect(JSON.stringify(session.sessionManager.buildSessionContext().messages).split(FOLLOW_UP)).toHaveLength(2);
		expect(session.live.agent.hasQueuedMessages()).toBe(false);
		const judged = [...prewalkJudge.mock.calls, ...parallelJudge.mock.calls].map(call => String(call[0]));
		// Control: the spies see the judges, which a typed prompt starts before its usage check.
		expect(judged.some(text => text.includes(PROMPT))).toBe(true);
		expect(judged.filter(text => text.includes(FOLLOW_UP))).toEqual([]);
	}, 20_000);

	it("a refused run that /new cuts while it takes queued input leaves the next session's queued input to the usage check", async () => {
		const usage = gptUsage();
		const session = startSession();
		const STEER = "A steer queued during the usage check";
		let queued = false;
		usage.onGptCheck = () => {
			if (queued) return;
			queued = true;
			session.live.agent.steer({ role: "user", content: [{ type: "text", text: STEER }], timestamp: 2 });
		};
		// Holds the refused run as it takes the steer (its route hook's notice is out) until `/new` aborts it.
		const taking = Promise.withResolvers<void>();
		let held = false;
		const release = session.live.agent.addBeforeQueuedMessageDequeueHook(async signal => {
			if (held || session.notices.length === 0 || !signal) return;
			held = true;
			taking.resolve();
			const aborted = Promise.withResolvers<void>();
			if (signal.aborted) aborted.resolve();
			else signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
		});
		const prompted = settle(session.live.prompt(PROMPT));
		await withTimeout(taking.promise, 5_000, "the refused run took no queued input");
		expect(await settle(session.live.newSession())).toEqual({ value: true });
		release();
		await prompted;
		await session.live.waitForIdle();
		expect(session.live.agent.hasQueuedMessages()).toBe(false);
		// The next session's queued input: its usage check runs while the input still waits in the queue.
		usage.gpt = "healthy";
		usage.onGptCheck = undefined;
		const queuedAtCheck: boolean[] = [];
		usage.onCheck = () => queuedAtCheck.push(session.live.agent.hasQueuedMessages());
		session.live.agent.followUp({
			role: "user",
			content: [{ type: "text", text: "The next session's input" }],
			timestamp: 3,
		});
		await session.live.agent.continue();
		await session.live.waitForIdle();
		expect(queuedAtCheck[0]).toBe(true);
		expect(routesOf(session.requests)).toEqual([GPT_ROUTE]);
	}, 20_000);

	it("a refused prompt's setup sends no side request: no compaction, thinking classification or image description", async () => {
		const usage = gptUsage();
		usage.gpt = "healthy";
		const compaction = vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded");
		const classification = vi.spyOn(ModelControls.prototype, "applyAutoThinkingLevel").mockResolvedValue(undefined);
		const description = vi.fn(async () => {});
		const imageDescriptions = {
			describesFor: () => true,
			prepare: description,
			takeLateDescriptions: () => undefined,
			sideRequest: <T>(build: () => T) => build(),
		};
		const session = startSession({ extra: { imageDescriptions: imageDescriptions as unknown as ImageDescriptions } });
		session.live.setThinkingLevel(AUTO_THINKING);
		const sideWork = () => [compaction, classification, description].map(spy => spy.mock.calls.length);
		// Control: an answered prompt's setup does each of the three.
		expect(await settle(session.live.prompt("An answered prompt"))).toEqual({ value: true });
		await session.live.waitForIdle();
		const answered = sideWork();
		expect(answered.every(count => count > 0)).toBe(true);
		usage.gpt = "reserve";
		expect(await settle(session.live.prompt(PROMPT))).toEqual({ value: true });
		await session.live.waitForIdle();
		expect(sideWork()).toEqual(answered);
		// The reason names the model with the thinking level auto-thinking picked.
		expect(facts(session)).toMatchObject({
			requests: [GPT_ROUTE],
			starts: 2,
			stops: [
				undefined,
				{ ...STOP, reason: expect.stringContaining("Usage preflight blocked: reserve reached for") },
			],
		});
	}, 20_000);

	it("the session file holds the refused prompt once", async () => {
		const usage = gptUsage();
		usage.gpt = "healthy";
		const temp = await TempDir.create("omp-usage-refusal-file-");
		try {
			// The file is written once the history holds an answer, so an answered prompt goes first.
			const sessionManager = SessionManager.create(temp.path(), temp.path());
			const session = startSession({ sessionManager });
			expect(await settle(session.live.prompt("An answered prompt"))).toEqual({ value: true });
			await session.live.waitForIdle();
			usage.gpt = "reserve";
			expect(await settle(session.live.prompt(PROMPT))).toEqual({ value: true });
			await session.live.waitForIdle();
			await sessionManager.flush();
			const file = sessionManager.getSessionFile();
			expect(file).toBeString();
			const entries = (await Bun.file(file!).text())
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } });
			const prompts = entries.filter(
				entry =>
					entry.type === "message" &&
					entry.message?.role === "user" &&
					JSON.stringify(entry.message.content).includes(PROMPT),
			);
			expect(prompts).toHaveLength(1);
			expect(facts(session)).toMatchObject({ requests: [GPT_ROUTE], starts: 2, stops: [undefined, STOP] });
			await session.live.dispose();
		} finally {
			await temp.remove();
		}
	}, 20_000);

	it("the refusal ends only its own run: once GPT is healthy again, the next prompt goes to GPT", async () => {
		const usage = gptUsage();
		const session = startSession();
		await session.live.prompt(PROMPT);
		await session.live.waitForIdle();
		usage.gpt = "healthy";
		expect(await settle(session.live.prompt("The next prompt"))).toEqual({ value: true });
		await session.live.waitForIdle();
		expect(facts(session)).toMatchObject({ requests: [GPT_ROUTE], starts: 2, stops: [STOP, undefined] });
		expect(session.notices).toEqual([{ level: "error", message: REASON }]);
	}, 20_000);
});

describe("real RPC mode, a prompt the fail-closed usage check refuses", () => {
	type Frame = Record<string, unknown>;
	let stop: (() => Promise<void>) | undefined;

	afterEach(async () => {
		const own = stop;
		stop = undefined;
		await own?.();
	});

	it("gets exactly one response for its command id, then its prompt_result naming no_route", async () => {
		const temp = await TempDir.create("omp-rpc-usage-refusal-");
		const child = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "fixtures", "usage-refusal-rpc-agent.ts"), temp.path()],
			{
				cwd: temp.path(),
				env: { HOME: temp.path(), TMPDIR: temp.path(), PI_CODING_AGENT_DIR: temp.path(), PI_NO_TITLE: "1" },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
			},
		);
		const frames: Frame[] = [];
		let changed = Promise.withResolvers<void>();
		let ended = false;
		const reading = (async () => {
			try {
				for await (const frame of readJsonl<unknown>(child.stdout)) {
					if (isRecord(frame)) frames.push(frame);
					changed.resolve();
					changed = Promise.withResolvers<void>();
				}
			} finally {
				ended = true;
				changed.resolve();
			}
		})();
		stop = async () => {
			child.kill();
			await child.exited;
			await reading;
			await temp.remove();
		};
		const waitFor = (match: (frame: Frame) => boolean, message: string) =>
			withTimeout(
				(async () => {
					for (;;) {
						const found = frames.find(match);
						if (found) return found;
						if (ended) throw new Error(`RPC stdout ended before: ${message}`);
						await changed.promise;
					}
				})(),
				20_000,
				message,
			);
		const send = (command: Frame) => {
			child.stdin.write(`${JSON.stringify(command)}\n`);
			child.stdin.flush();
		};

		await waitFor(frame => frame.type === "ready", "the fixture never became ready");
		send({ id: "refused", type: "prompt", message: PROMPT });
		const result = await waitFor(
			frame => frame.type === "prompt_result" && frame.id === "refused",
			"no prompt_result for the refused prompt",
		);
		// A later command's response orders every frame written for the refused prompt before it.
		send({ id: "after", type: "get_state" });
		await waitFor(frame => frame.type === "response" && frame.id === "after", "no response to get_state");

		const sonnet = "anthropic/claude-sonnet-4-5";
		expect(frames.filter(frame => frame.type === "response" && frame.id === "refused")).toEqual([
			expect.objectContaining({ command: "prompt", success: true }),
		]);
		expect(result).toMatchObject({
			agentInvoked: true,
			status: "error",
			error: { code: "no_route", route: sonnet, retryable: false },
		});
		expect(JSON.stringify(frames)).not.toContain("SENT_ANSWER");
	}, 60_000);
});
