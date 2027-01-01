/**
 * An extension's `session_stop` handlers hear of every end of a main session's run exactly once, whatever ended it. A
 * run that something else goes on with (a background job, a scheduled follow-up, a newer prompt) tells them at the loop
 * that really ends it, or when that something goes away without a turn. At an end that cannot continue,
 * every handler hears of it and no answer starts a turn. An end that a person or the session's own shutdown caused tells
 * them nothing.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { MockModelOptions, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { SessionStopEvent, SessionStopEventResult } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTracker } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { compactionResult } from "./helpers/agent-session-8";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";
import { activateTodoTool } from "./helpers/agent-session-setup";

const REPLY = "first reply";
const NEXT = "next reply";
const HOOK_CONTEXT = "HOOK_CONTEXT";
const CONTINUE: SessionStopEventResult = { continue: true, additionalContext: HOOK_CONTEXT };
const BLOCK: SessionStopEventResult = { decision: "block", reason: HOOK_CONTEXT };
const SUMMARY = "COMPACTED_HISTORY";
/** Over the `soft` compaction threshold that {@link COMPACTS} sets. */
const LARGE = { input: 150_000 };
const COMPACTS = {
	"compaction.enabled": true,
	"compaction.methodOrder": ["soft"],
	"compaction.thresholdTokens": 100_000,
	"compaction.keepRecentTokens": 1,
	"compaction.autoContinue": true,
};

const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

function textOf(message: AgentMessage | undefined): string {
	if (message?.role !== "assistant") return "";
	return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

/** What every pass and the end after it add to `heard` when nothing continues the run. */
const ended = (reply: string) => [`stop: ${reply}`, `later handler: ${reply}`, `end: ${reply}`];

interface StartOptions {
	/** What the first stop handler answers at its next passes, in order; nothing once it is empty. */
	answers?: SessionStopEventResult[];
	onStop?: (event: SessionStopEvent) => void | Promise<void>;
	onCompact?: () => void;
	/** The extension gives a compaction its summary; the default. */
	summarizes?: boolean;
	settings?: Record<string, unknown>;
	tools?: AgentTool[];
	jobs?: AsyncJobManager;
}

async function start(responses: NonNullable<MockModelOptions["responses"]>, options: StartOptions = {}) {
	/** The stop handlers and the extension `agent_end`s, in order, each with the reply it names. */
	const heard: string[] = [];
	const answers = options.answers ?? [];
	const sessionManager = SessionManager.inMemory(h.dir.path());
	const extensionRunner = await h.extensions(pi => {
		pi.on("session_stop", async event => {
			// A later turn of the event loop: the run's end must wait for the handler.
			await setImmediate();
			await options.onStop?.(event);
			heard.push(`stop: ${textOf(event.last_assistant_message)}`);
			return answers.shift();
		});
		pi.on("session_stop", event => {
			heard.push(`later handler: ${textOf(event.last_assistant_message)}`);
		});
		pi.on("agent_end", event => {
			const state = event.awaitingAsyncWork ? "waits" : event.willContinue ? "goes on" : "end";
			heard.push(`${state}: ${textOf(event.messages.findLast(message => message.role === "assistant"))}`);
		});
		pi.on("session_before_compact", event => {
			options.onCompact?.();
			if (options.summarizes === false) return;
			return { compaction: compactionResult(event.preparation, SUMMARY) };
		});
	}, sessionManager);
	const { session, agent, mock } = h.create({
		// The names of the session's model: an overflow of another model's reply is not compacted for.
		mock: { provider: "anthropic", id: "claude-sonnet-4-5", responses },
		tools: options.tools,
		settings: {
			"compaction.enabled": false,
			"contextPromotion.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			...options.settings,
		},
		defaultRole: true,
		sessionManager,
		extensionRunner,
		agentId: options.jobs ? "Main" : undefined,
		asyncJobManager: options.jobs,
	});
	return {
		session,
		agent,
		mock,
		heard,
		requestText: (index: number) => JSON.stringify(mock.calls[index]?.context.messages ?? []),
		/** One prompt and every loop of its run that needs nothing from outside. */
		async prompt(text = "Answer this request.") {
			await session.prompt(text);
			await settle(session);
		},
	};
}

/** Waits until the session is idle and its extensions heard what they are told without being awaited. */
async function settle(session: AgentSession): Promise<void> {
	await session.waitForIdle();
	await setImmediate();
	await session.waitForIdle();
}

const says = (text: string, rest: Partial<MockResponse> = {}): MockResponse => ({ content: [text], ...rest });
const YIELD: MockResponse = {
	content: [REPLY, { type: "toolCall", id: "yield-call", name: "yield", arguments: {} }],
	stopReason: "toolUse",
};
const PROVIDER_ABORT = says(REPLY, { stopReason: "aborted", errorMessage: "The provider ended the stream." });

/** Enough history for a compaction to take. */
const EARLIER = "EARLIER_REQUEST ".repeat(200);

/** Lets an active goal's compaction go on with a finished turn. */
function activateGoal(session: AgentSession): void {
	const now = Date.now();
	session.setGoalModeState({
		enabled: true,
		mode: "active",
		goal: {
			id: "active-goal",
			objective: "Finish the work.",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		},
	});
}

/** Holds the check after the next turn until `release`; it then finds nothing to do. */
function holdNextCheck() {
	const entered = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	h.defer(() => held.resolve());
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(async () => {
		entered.resolve();
		await held.promise;
		return { continuationScheduled: false };
	});
	return { entered: entered.promise, release: held.resolve };
}

it("runs the handlers once at a normal end, up to a block, which continues the run", async () => {
	const run = await start([says(REPLY), says(NEXT)], { answers: [BLOCK] });
	await run.prompt();
	expect(run.heard).toEqual([`stop: ${REPLY}`, `goes on: ${REPLY}`, ...ended(NEXT)]);
	expect(run.mock.calls).toHaveLength(2);
	expect(run.requestText(1)).toContain(HOOK_CONTEXT);
});

describe("an end that cannot continue", () => {
	it.each<{ name: string; reply: MockResponse; arrange?: () => void }>([
		{ name: "a successful yield", reply: YIELD },
		{ name: "an abort that the provider sent", reply: PROVIDER_ABORT },
		{
			name: "an abort that the provider sent while a handoff generates",
			reply: PROVIDER_ABORT,
			arrange: () => {
				vi.spyOn(SessionMaintenance.prototype, "speculationCompletion").mockReturnValue(Promise.resolve());
			},
		},
		{
			name: "an error that leaves a tool call open",
			reply: { ...YIELD, stopReason: "error", errorMessage: "Request rejected" },
		},
		{
			name: "a failed check after the turn",
			reply: says(REPLY),
			arrange: () => {
				vi.spyOn(SessionMaintenance.prototype, "checkCompaction")
					.mockRejectedValueOnce(new Error("The check failed"))
					.mockRejectedValueOnce(new Error("The check failed"));
			},
		},
	])("$name: every handler hears of it once, and no answer starts a turn", async ({ reply, arrange }) => {
		arrange?.();
		const run = await start([reply, reply, says(NEXT)], {
			answers: [BLOCK, CONTINUE],
			tools: [stubTool("yield")],
		});
		await run.prompt();
		expect(run.heard.splice(0)).toEqual(ended(REPLY));
		await run.prompt();
		expect(run.heard.splice(0)).toEqual(ended(REPLY));
		expect(run.mock.calls).toHaveLength(2);

		await run.prompt("A new request.");
		expect(run.heard).toEqual(ended(NEXT));
		expect(run.requestText(2)).toContain("A new request.");
		expect(run.requestText(2)).not.toContain(HOOK_CONTEXT);
	});

	it("a stop of the model router: every handler hears of it once, and no answer starts a turn", async () => {
		const run = await start([], { answers: [BLOCK], settings: { "retry.maxDelayMs": 1000 } });
		const stops: unknown[] = [];
		run.session.subscribe(event => {
			if (event.type === "agent_end") stops.push(event.stop?.code);
		});
		h.registry.suppressSelector("anthropic/claude-sonnet-4-5", Date.now() + 60 * 60_000, { cause: "overloaded" });
		await run.prompt();
		expect(run.heard).toEqual(ended(""));
		expect(stops).toEqual(["model_cooldown"]);
		expect(run.mock.calls).toHaveLength(0);
	});
});

describe("a run that waits for a background job", () => {
	interface BackgroundJob {
		jobs: AsyncJobManager;
		/** Kills the job, whose process then ends. */
		cancel(): void;
		/** Lets the job end with its result. */
		finish(): Promise<void>;
		acknowledge(): void;
	}

	function backgroundJob(): BackgroundJob {
		const jobs = new AsyncJobManager({});
		const result = Promise.withResolvers<string>();
		h.defer(async () => {
			result.resolve("JOB_RESULT");
			await jobs.dispose();
		});
		const id = jobs.register("bash", "Background job", () => result.promise, { ownerId: "Main" });
		return {
			jobs,
			cancel() {
				jobs.cancel(id, { ownerId: "Main" });
				result.resolve("KILLED");
			},
			async finish() {
				result.resolve("JOB_RESULT");
				await jobs.getJob(id)?.promise;
			},
			acknowledge() {
				jobs.acknowledgeDeliveries([id]);
			},
		};
	}

	const endings: Array<{ name: string; end: (job: BackgroundJob) => unknown }> = [
		{ name: "the job is cancelled", end: job => job.cancel() },
		{
			name: "its result was read before it ended",
			end: job => {
				job.acknowledge();
				return job.finish();
			},
		},
		{
			name: "its result goes elsewhere",
			end: async job => {
				h.defer(job.jobs.registerDeliverySink("Main", () => {}));
				await job.finish();
				await job.jobs.drainDeliveries({ filter: { ownerId: "Main" } });
			},
		},
	];

	it.each(endings)("tells the handlers once the wait is over with no turn: $name", async ({ end }) => {
		const job = backgroundJob();
		const run = await start([says(REPLY)], { jobs: job.jobs });
		await run.prompt();
		expect(run.heard.splice(0)).toEqual([`waits: ${REPLY}`]);
		await end(job);
		await run.session.waitForRunEnd();
		await settle(run.session);
		expect(run.heard).toEqual(ended(REPLY));
		expect(run.mock.calls).toHaveLength(1);
	});

	it("lets an answer continue the run after the wait", async () => {
		const job = backgroundJob();
		const run = await start([says(REPLY), says(NEXT)], { jobs: job.jobs, answers: [CONTINUE] });
		await run.prompt();
		job.cancel();
		await run.session.waitForRunEnd();
		await settle(run.session);
		expect(run.heard).toEqual([`waits: ${REPLY}`, `stop: ${REPLY}`, `later handler: ${REPLY}`, ...ended(NEXT)]);
		expect(run.mock.calls).toHaveLength(2);
		expect(run.requestText(1)).toContain(HOOK_CONTEXT);
	});

	it("leaves the handlers to the turn that the job's result starts", async () => {
		const job = backgroundJob();
		const run = await start([PROVIDER_ABORT, says(NEXT)], { jobs: job.jobs });
		await run.prompt();
		await job.finish();
		await run.session.waitForRunEnd();
		await settle(run.session);
		expect(run.heard).toEqual([`waits: ${REPLY}`, ...ended(NEXT)]);
		expect(run.requestText(1)).toContain("JOB_RESULT");
	});

	it("takes no answer after the wait where the run could not continue before it", async () => {
		const job = backgroundJob();
		const run = await start([PROVIDER_ABORT], { jobs: job.jobs, answers: [BLOCK] });
		await run.prompt();
		job.cancel();
		await run.session.waitForRunEnd();
		await settle(run.session);
		expect(run.heard).toEqual([`waits: ${REPLY}`, ...ended(REPLY)]);
		expect(run.mock.calls).toHaveLength(1);
	});

	it("drops an answer that comes after a new prompt took the session", async () => {
		const job = backgroundJob();
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		h.defer(() => answer.resolve());
		const run = await start([says(REPLY), says(NEXT)], {
			jobs: job.jobs,
			answers: [CONTINUE],
			onStop: async event => {
				if (textOf(event.last_assistant_message) !== REPLY) return;
				asked.resolve();
				await answer.promise;
			},
		});
		await run.prompt();
		job.cancel();
		await asked.promise;
		const admitted = Promise.withResolvers<void>();
		const next = run.session.prompt("A new request.", { onPromptAdmitted: admitted.resolve });
		await admitted.promise;
		answer.resolve();
		await next;
		await settle(run.session);
		expect(run.mock.calls).toHaveLength(2);
		expect(run.requestText(1)).toContain("A new request.");
		expect(run.requestText(1)).not.toContain(HOOK_CONTEXT);
		expect(run.heard.slice(-3)).toEqual(ended(NEXT));
		expect(run.heard.filter(entry => entry === `stop: ${REPLY}`)).toHaveLength(1);
	});

	it("tells the handlers nothing when a person stops the wait", async () => {
		const job = backgroundJob();
		const run = await start([says(REPLY)], { jobs: job.jobs });
		await run.prompt();
		await run.session.abort({ reason: USER_INTERRUPT_LABEL });
		await settle(run.session);
		expect(run.session.isRunActive).toBe(false);
		expect(run.heard).toEqual([`waits: ${REPLY}`, `end: ${REPLY}`]);
	});

	it("still tells the handlers after a /compact during the wait", async () => {
		const job = backgroundJob();
		const run = await start([says("earlier reply"), says(REPLY)], { jobs: job.jobs, settings: COMPACTS });
		await run.prompt(EARLIER);
		await run.prompt();
		await run.session.compact();
		await settle(run.session);
		expect(run.session.isRunActive).toBe(true);
		run.heard.length = 0;
		job.cancel();
		await run.session.waitForRunEnd();
		await settle(run.session);
		expect(run.heard).toEqual(ended(REPLY));
	});

	it("tells the handlers nothing when /compact comes with the stop of the wait", async () => {
		const job = backgroundJob();
		const run = await start([says("earlier reply"), says(REPLY), says(NEXT)], { jobs: job.jobs, settings: COMPACTS });
		await run.prompt(EARLIER);
		await run.prompt();
		run.heard.length = 0;
		await Promise.allSettled([run.session.abort({ reason: USER_INTERRUPT_LABEL }), run.session.compact()]);
		job.cancel();
		await run.session.waitForRunEnd();
		await settle(run.session);
		expect(run.heard).toEqual([`end: ${REPLY}`]);
		expect(run.mock.calls).toHaveLength(2);
	});

	it("tells the handlers nothing when a turn was aborted without a reason and /compact followed", async () => {
		const job = backgroundJob();
		const requested = Promise.withResolvers<void>();
		const run = await start(
			[
				says("earlier reply"),
				() => {
					requested.resolve();
					return says(REPLY, { delayMs: 30_000 });
				},
			],
			{ jobs: job.jobs, settings: COMPACTS },
		);
		await run.prompt(EARLIER);
		await settle(run.session);
		run.heard.length = 0;
		const prompted = run.session.prompt("Answer this request.");
		await requested.promise;
		await run.session.abort();
		await prompted;
		await settle(run.session);
		await Promise.allSettled([run.session.compact()]);
		job.cancel();
		await run.session.waitForRunEnd();
		await settle(run.session);
		expect(run.heard.filter(entry => !entry.startsWith("end"))).toEqual([]);
	});
});

describe("a loop that something goes on after", () => {
	it("is a turn of its own before the turn of input that was queued as it ended", async () => {
		const run = await start([says(REPLY), says(NEXT)]);
		const check = holdNextCheck();
		const prompted = run.session.prompt("Answer this request.");
		await check.entered;
		await run.session.prompt("And this.", { streamingBehavior: "followUp" });
		check.release();
		await prompted;
		await settle(run.session);
		expect(run.heard).toEqual([`stop: ${REPLY}`, `later handler: ${REPLY}`, `goes on: ${REPLY}`, ...ended(NEXT)]);
		expect(run.requestText(1)).toContain("And this.");
	});

	it("leaves the handlers to the turn that a yield's compaction scheduled for the goal", async () => {
		const run = await start([says("earlier reply"), { ...YIELD, usage: LARGE }, says(NEXT)], {
			settings: COMPACTS,
			tools: [stubTool("yield")],
		});
		await run.prompt(EARLIER);
		run.heard.length = 0;
		activateGoal(run.session);
		await run.prompt();
		expect(run.mock.calls).toHaveLength(3);
		expect(run.heard).toEqual([`goes on: ${REPLY}`, ...ended(NEXT)]);
	});

	it("leaves the handlers to the retry after an overflow that left a tool call open", async () => {
		const overflow: MockResponse = {
			...YIELD,
			stopReason: "error",
			errorMessage: "context_length_exceeded: Your input exceeds the context window of this model.",
		};
		const run = await start([says("earlier reply"), overflow, says(NEXT)], { settings: COMPACTS });
		await run.prompt(EARLIER);
		run.heard.length = 0;
		await run.prompt();
		expect(run.mock.calls).toHaveLength(3);
		expect(run.heard).toEqual([expect.stringMatching(/^goes on: /), ...ended(NEXT)]);
	});

	it.each(["a run that started meanwhile", "a prompt still in its setup"] as const)(
		"leaves the handlers to %s",
		async newer => {
			const inSetup = Promise.withResolvers<void>();
			const setup = Promise.withResolvers<void>();
			h.defer(() => setup.resolve());
			const nextHeard = Promise.withResolvers<void>();
			const run = await start([says(REPLY), says(NEXT)], {
				onStop: event => {
					if (textOf(event.last_assistant_message) === NEXT) nextHeard.resolve();
				},
			});
			const check = holdNextCheck();
			// Started at the core, so the older loop's check does not hold the newer prompt back.
			const older = run.agent.prompt("Answer this request.");
			await check.entered;
			if (newer === "a prompt still in its setup") {
				vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
					async () => {
						inSetup.resolve();
						await setup.promise;
					},
				);
			}
			const next = run.session.prompt("A new request.");
			await (newer === "a prompt still in its setup" ? inSetup.promise : nextHeard.promise);
			check.release();
			await setImmediate();
			setup.resolve();
			await Promise.all([older, next]);
			await settle(run.session);
			expect(run.heard.filter(entry => entry.startsWith("stop: "))).toEqual([`stop: ${NEXT}`]);
			expect(run.heard.at(-1)).toBe(`end: ${NEXT}`);
			expect(run.mock.calls).toHaveLength(2);
		},
	);
});

describe("a scheduled follow-up that starts no turn", () => {
	it("tells the handlers then, with the history as the compaction that scheduled it left it", async () => {
		const histories: string[] = [];
		const run = await start([says("earlier reply"), says(REPLY, { usage: LARGE })], {
			settings: { ...COMPACTS, "session.maxCost": 1 },
			onStop: event => {
				histories.push(JSON.stringify(event.messages));
			},
			// The cap is reached before the compaction's own follow-up can start.
			onCompact: () => run.session.costGate.record(1),
		});
		await run.prompt(EARLIER);
		run.heard.length = 0;
		histories.length = 0;
		activateGoal(run.session);
		await run.prompt();
		expect(run.mock.calls).toHaveLength(2);
		expect(run.heard).toEqual([`goes on: ${REPLY}`, ...ended(REPLY)]);
		expect(histories).toEqual([expect.stringContaining(SUMMARY)]);
		expect(histories[0]).not.toContain("EARLIER_REQUEST");
	});

	it.each([CONTINUE, BLOCK])("takes no answer while the compaction that stopped it still runs: %o", async answer => {
		const compacting = Promise.withResolvers<void>();
		const compacted = Promise.withResolvers<void>();
		h.defer(() => compacted.resolve());
		const run = await start([says("earlier reply"), says(REPLY), says(NEXT)], {
			answers: [{}, answer],
			settings: { ...COMPACTS, "todo.enabled": true, "todo.reminders": true, "todo.remindersMax": 1 },
			summarizes: false,
		});
		vi.spyOn(compaction, "compact").mockImplementationOnce(async preparation => {
			compacting.resolve();
			await compacted.promise;
			return compactionResult(preparation, SUMMARY);
		});
		let maintenance: SessionMaintenance | undefined;
		const check = SessionMaintenance.prototype.checkCompaction;
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(function (
			this: SessionMaintenance,
			...args
		) {
			maintenance = this;
			return check.apply(this, args);
		});
		await run.prompt(EARLIER);
		run.heard.length = 0;
		activateTodoTool(run.session, h.dir.path());
		run.session.setTodoPhases([{ name: "Review", tasks: [{ content: "Finish the review", status: "pending" }] }]);
		let work: Promise<unknown> | undefined;
		const checkTodos = TodoTracker.prototype.checkCompletion;
		vi.spyOn(TodoTracker.prototype, "checkCompletion").mockImplementationOnce(async function (
			this: TodoTracker,
			message,
		) {
			work = maintenance?.runAutoCompaction("threshold", false, { autoContinue: false });
			await compacting.promise;
			return checkTodos.call(this, message);
		});
		await run.prompt();
		expect(run.session.isCompacting).toBe(true);
		expect(run.heard).toEqual([`goes on: ${REPLY}`, ...ended(REPLY)]);
		compacted.resolve();
		await work;
		await settle(run.session);
		expect(run.mock.calls).toHaveLength(2);
	});

	it("tells the handlers nothing more when it is their own, and starts their next run afresh", async () => {
		const active: boolean[] = [];
		const usage = vi.spyOn(h.auth.health, "model").mockResolvedValue({ state: "healthy", accounts: [] });
		const run = await start([says(REPLY), says(NEXT)], {
			answers: [CONTINUE],
			settings: { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" },
			onStop: async event => {
				active.push(event.stop_hook_active);
				if (textOf(event.last_assistant_message) !== REPLY) return;
				usage.mockResolvedValueOnce({ state: "depleted", accounts: [] });
				await run.session.sendCustomMessage(
					{ customType: "card", content: "OTHER_CONTEXT", display: false },
					{ deliverAs: "nextTurn" },
				);
			},
		});
		await run.prompt();
		expect(run.heard.splice(0)).toEqual([
			`stop: ${REPLY}`,
			`later handler: ${REPLY}`,
			`goes on: ${REPLY}`,
			`end: ${REPLY}`,
		]);
		expect(run.mock.calls).toHaveLength(1);

		await run.prompt("A new request.");
		expect(run.heard).toEqual(ended(NEXT));
		expect(run.requestText(1)).toContain("OTHER_CONTEXT");
		expect(run.requestText(1)).not.toContain(HOOK_CONTEXT);
		expect(active).toEqual([false, false]);
	});
});

it("gives a prompt that overtakes the handlers' own follow-up the turn instead", async () => {
	const inPreflight = Promise.withResolvers<void>();
	const preflight = Promise.withResolvers<void>();
	h.defer(() => preflight.resolve());
	const usage = vi.spyOn(h.auth.health, "model").mockResolvedValue({ state: "healthy", accounts: [] });
	const run = await start([says(REPLY), says(NEXT)], {
		answers: [CONTINUE],
		settings: { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" },
		onStop: event => {
			if (textOf(event.last_assistant_message) !== REPLY) return;
			usage.mockImplementationOnce(async () => {
				inPreflight.resolve();
				await preflight.promise;
				return { state: "depleted", accounts: [] };
			});
		},
	});
	const prompted = run.session.prompt("Answer this request.");
	await inPreflight.promise;
	await run.session.prompt("A new request.", { streamingBehavior: "followUp" });
	preflight.resolve();
	await prompted;
	await settle(run.session);
	expect(run.heard).toEqual([`stop: ${REPLY}`, `later handler: ${REPLY}`, `goes on: ${REPLY}`, ...ended(NEXT)]);
	expect(run.mock.calls).toHaveLength(2);
	expect(run.requestText(1)).toContain("A new request.");
});

it("gives the handlers the history as the turn's own compaction left it", async () => {
	const histories: string[] = [];
	const run = await start([says("earlier reply"), says(REPLY, { usage: LARGE })], {
		settings: COMPACTS,
		onStop: event => {
			histories.push(JSON.stringify(event.messages));
		},
	});
	await run.prompt(EARLIER);
	run.heard.length = 0;
	histories.length = 0;
	await run.prompt();
	expect(run.heard).toEqual(ended(REPLY));
	expect(histories).toEqual([expect.stringContaining(SUMMARY)]);
	expect(histories[0]).not.toContain("EARLIER_REQUEST");
});

describe("an end that a person or the session's shutdown caused", () => {
	const slow = says(REPLY, { delayMs: 30_000 });

	it("tells the handlers nothing of a reply that was stopped", async () => {
		const requested = Promise.withResolvers<void>();
		const run = await start([
			() => {
				requested.resolve();
				return slow;
			},
		]);
		const prompted = run.session.prompt("Answer this request.");
		await requested.promise;
		await run.session.abort({ reason: USER_INTERRUPT_LABEL });
		await prompted;
		await settle(run.session);
		expect(run.heard).toEqual(["end: "]);
	});

	it("tells the handlers nothing when a person stops the wait before a retry", async () => {
		const run = await start(
			[says("", { stopReason: "error", errorMessage: "503 service unavailable" }), says(NEXT)],
			{
				answers: [BLOCK],
				settings: { "retry.enabled": true, "retry.baseDelayMs": 30_000, "retry.modelFallback": false },
			},
		);
		const waiting = Promise.withResolvers<void>();
		run.session.subscribe(event => {
			if (event.type === "auto_retry_start") waiting.resolve();
		});
		const prompted = run.session.prompt("Answer this request.");
		await waiting.promise;
		run.session.abortRetry();
		await prompted;
		await settle(run.session);
		expect(run.heard.filter(entry => !entry.startsWith("end"))).toEqual([]);
		expect(run.mock.calls).toHaveLength(1);
	});

	it("tells them of the queued input's turn, not of the run that was stopped before its first request", async () => {
		const run = await start([says(REPLY)]);
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		h.defer(
			run.agent.addBeforeModelCall(async () => {
				preparing.resolve();
				await prepared.promise;
			}),
		);
		await run.session.steer("Stop before this is sent.");
		const turn = run.agent.continue();
		await preparing.promise;
		const aborted = run.session.abort({ reason: USER_INTERRUPT_LABEL });
		prepared.resolve();
		await Promise.all([aborted, turn]);
		await settle(run.session);
		expect(run.heard).toEqual(["end: ", ...ended(REPLY)]);
		expect(run.mock.calls).toHaveLength(1);
	});

	it("tells them of a turn that /compact cut only once that turn has gone on and ended", async () => {
		const requested = Promise.withResolvers<void>();
		const run = await start(
			[
				says("earlier reply"),
				() => {
					requested.resolve();
					return slow;
				},
				says(NEXT),
			],
			{ settings: COMPACTS },
		);
		await run.prompt(EARLIER);
		run.heard.length = 0;
		const prompted = run.session.prompt("Answer this request.");
		await requested.promise;
		await run.session.compact();
		await prompted;
		await settle(run.session);
		expect(run.heard).toEqual(ended(NEXT));
	});

	it("tells them nothing of a run that a dispose ended", async () => {
		const run = await start([says(REPLY)]);
		const check = holdNextCheck();
		const prompted = run.session.prompt("Answer this request.");
		await check.entered;
		const disposed = run.session.dispose();
		check.release();
		await Promise.all([prompted, disposed]);
		await setImmediate();
		expect(run.heard.filter(entry => entry.startsWith("stop: "))).toEqual([]);
	});

	it("starts the next run afresh after a stop whose cleanup failed", async () => {
		const active: boolean[] = [];
		const run = await start([says(REPLY), says(REPLY), says(NEXT)], {
			answers: [CONTINUE],
			onStop: event => {
				active.push(event.stop_hook_active);
			},
		});
		const reached = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		h.defer(() => held.resolve());
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction")
			.mockResolvedValueOnce({ continuationScheduled: false })
			.mockImplementationOnce(async () => {
				reached.resolve();
				await held.promise;
				return { continuationScheduled: false, automaticContinuationBlocked: true };
			});
		const prompted = run.session.prompt("Answer this request.");
		await reached.promise;
		vi.spyOn(GoalRuntime.prototype, "onTaskAborted").mockRejectedValueOnce(new Error("The cleanup failed"));
		const aborted = run.session.abort({ reason: USER_INTERRUPT_LABEL });
		held.resolve();
		await expect(aborted).rejects.toThrow("The cleanup failed");
		await prompted;
		await settle(run.session);
		expect(active).toEqual([false]);

		await run.prompt("A new request.");
		expect(active).toEqual([false, false]);
	});
});
