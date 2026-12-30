/**
 * `task.pendingJobs: block` with a model that answers the reminder about its
 * running jobs with text only: one reminder, then the run waits for the jobs
 * without a request, and their results still reach the report. A reminder on
 * every turn end spent the request budget within seconds, and the run ended
 * without the result.
 */
import { afterEach, expect, it, setDefaultTimeout, vi } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

setDefaultTimeout(20_000);

const AGENT_ID = "Builder";
const PARENT_ID = "Main";
const REMINDER = "You cannot finish while";
const QUESTION = "Parent asks: which build is it?";
/** The model gives up its jobs after this many requests, so that a run that never goes quiet ends. */
const RUNAWAY = 12;
const AGENT: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	tools: ["read"],
	source: "bundled",
};

const workspace = useMockWorkspace("@omp-pending-jobs-block-", "test/pending-jobs-block", {
	irc: true,
	jobs: true,
});
const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Text of the newest message the model did not write. */
function latestInput(context: Context): string {
	const content: unknown = context.messages.findLast(message => message.role !== "assistant")?.content;
	return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

/**
 * Starts a subagent whose first turn leaves `jobs` running and ends with text.
 * It answers a finished job with that job's result, everything else with text.
 */
async function startRun(options: {
	jobs: string[];
	/** Job the model starts while it reports the first of `jobs`. */
	later?: string;
	idleTimeout: string;
	/** `task.softRequestBudget`: the run's free turns stop at 1.5 times as many requests. */
	budget?: number;
	/** Runs while the model answers {@link QUESTION}. */
	onQuestion?: () => Promise<void>;
	structured?: boolean;
	/** `false` registers the jobs as observed ones, which do not keep the run open. */
	holdsRun?: boolean;
	signal?: AbortSignal;
}) {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => authStorage.close());
	const ids = options.later ? [...options.jobs, options.later] : options.jobs;
	const jobs = new Map(ids.map(id => [id, Promise.withResolvers<string>()]));
	const start = (id: string) =>
		workspace.manager.register("bash", `build ${id}`, ({ signal }) => untilAborted(signal, jobs.get(id)!.promise), {
			id,
			ownerId: AGENT_ID,
			holdsRun: options.holdsRun,
		});
	const finish = (id: string) => jobs.get(id)?.resolve(`RESULT-${id}`);
	cleanups.push(() => ids.forEach(finish));
	const inputs: string[] = [];
	const times: number[] = [];
	/** For each prompt the run sent after its first turn began: whether a turn was running then. */
	const promptedMidTurn: boolean[] = [];
	const waiting = Promise.withResolvers<void>();
	const pauses: Array<PromiseWithResolvers<void>> = [];
	const pause = (n: number) => (pauses[n - 1] ??= Promise.withResolvers<void>());
	/** Notes when the run's turns end with a job still running, and when the run starts to wait for its end. */
	const watch = () => {
		const session = localSession(AgentRegistry.global().get(AGENT_ID)!.session!);
		let paused = 0;
		cleanups.push(
			session.subscribe(event => {
				if (event.type === "agent_pause") pause(++paused).resolve();
			}),
		);
		const prompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementation((...args) => {
			promptedMidTurn.push(session.isStreaming);
			return prompt(...args);
		});
		const waitForRunEnd = session.waitForRunEnd.bind(session);
		vi.spyOn(session, "waitForRunEnd").mockImplementation(() => {
			waiting.resolve();
			return waitForRunEnd();
		});
	};
	const report = (text: string): MockResponse =>
		options.structured
			? { content: [{ type: "toolCall", name: "yield", arguments: { data: text } }] }
			: { content: [text] };
	const mock = createMockModel({
		handler: async context => {
			const input = latestInput(context);
			inputs.push(input);
			times.push(performance.now());
			if (inputs.length === 1) {
				watch();
				options.jobs.forEach(start);
				return report("STARTED");
			}
			if (inputs.length >= RUNAWAY) ids.forEach(finish);
			const result = ids.find(id => input.includes(`RESULT-${id}`));
			if (options.later && result === options.jobs[0]) start(options.later);
			if (result) return report(`REPORT with RESULT-${result}`);
			if (input.includes(QUESTION)) {
				await options.onQuestion?.();
				return { content: ["ANSWER"] };
			}
			return { content: ["The build still runs."] };
		},
	});
	const modelRegistry = new ModelRegistry(authStorage);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	cleanups.push(workspace.manager.registerDeliverySink(PARENT_ID, () => {}));
	const run = runSubprocess({
		cwd: workspace.join("home", "work"),
		artifactsDir: workspace.join("artifacts"),
		agent: AGENT,
		task: "start the build and report its result",
		index: 0,
		id: AGENT_ID,
		parentAgentId: PARENT_ID,
		asyncJobManager: workspace.manager,
		outputSchema: options.structured ? {} : undefined,
		modelOverride: "mock/mock-model",
		authStorage,
		modelRegistry,
		settings: quietWorkerSettings({
			"todo.enabled": false,
			"task.pendingJobs": "block",
			"wait.idleTimeout": options.idleTimeout,
			"task.softRequestBudgetNotice": false,
			...(options.budget === undefined ? {} : { "task.softRequestBudget": options.budget }),
			modelRoles: { default: "mock/mock-model" },
		}),
		enableLsp: false,
		enableMCP: false,
		enableIrc: true,
		signal: options.signal,
	});
	return {
		run,
		finish,
		inputs,
		times,
		promptedMidTurn,
		reminders: () => inputs.filter(input => input.includes(REMINDER)),
		/** Settles once the run waits for its jobs; a run that never does ends at {@link RUNAWAY}. */
		quiet: () => Promise.race([waiting.promise, run]),
		/** Settles once `n` of the run's turns ended with a job still running. */
		paused: (n: number) => Promise.race([pause(n).promise, run]),
	};
}

it("reminds a text-only model once and waits for its job without a request", async () => {
	const child = await startRun({ jobs: ["one"], idleTimeout: "30m" });

	await child.quiet();
	child.finish("one");
	const result = await child.run;

	expect(child.reminders()).toHaveLength(1);
	expect(child.inputs).toHaveLength(3);
	expect(result.exitCode).toBe(0);
	expect(result.output).toContain("REPORT with RESULT-one");
});

it.each([true, false])(
	"reminds once and waits for a job whether it holds the run or not (holdsRun %p)",
	async holdsRun => {
		const child = await startRun({ jobs: ["one"], idleTimeout: "none", holdsRun });

		await child.quiet();
		// The fault is reminders that should not be sent, and no event marks their absence. A run that reminds on
		// every pass reaches RUNAWAY and ends well within this real delay; one that waits sends none in it.
		await Promise.race([child.run, Bun.sleep(300)]);
		expect(child.reminders()).toHaveLength(1);
		child.finish("one");
		const result = await child.run;

		expect(child.reminders()).toHaveLength(1);
		expect(result.exitCode).toBe(0);
	},
);

it("asks for a fresh yield once the job of a yielded run is done", async () => {
	const child = await startRun({ jobs: ["one"], idleTimeout: "none", structured: true });

	await child.quiet();
	child.finish("one");
	const result = await child.run;

	expect(child.reminders()).toHaveLength(1);
	expect(result.exitCode).toBe(0);
	expect(result.output).toContain("REPORT with RESULT-one");
	expect(result.output).not.toContain("STARTED");
});

it("keeps waiting for the second job after the first one ended", async () => {
	const child = await startRun({ jobs: ["one", "two"], idleTimeout: "30m" });

	await child.quiet();
	child.finish("one");
	await child.paused(3);
	child.finish("two");
	const result = await child.run;

	expect(child.reminders()).toHaveLength(1);
	expect(child.reminders()[0]).toContain("build one");
	expect(child.reminders()[0]).toContain("build two");
	expect(child.inputs).toHaveLength(4);
	expect(result.exitCode).toBe(0);
	expect(result.output).toContain("REPORT with RESULT-two");
});

it("reminds of a job started during the wait", async () => {
	const child = await startRun({ jobs: ["one"], later: "two", idleTimeout: "none" });

	await child.quiet();
	child.finish("one");
	await child.paused(4);
	child.finish("two");
	const result = await child.run;

	expect(child.reminders()).toHaveLength(2);
	expect(child.reminders()[1]).toContain("build two");
	expect(child.inputs).toHaveLength(5);
	expect(result.exitCode).toBe(0);
	expect(result.output).toContain("REPORT with RESULT-two");
});

it("answers a message during the wait and goes on waiting", async () => {
	const child = await startRun({ jobs: ["one"], idleTimeout: "30m" });

	await child.quiet();
	await IrcBus.global().send({ from: PARENT_ID, to: AGENT_ID, body: QUESTION });
	await child.paused(3);
	child.finish("one");
	const result = await child.run;

	expect(child.inputs[2]).toContain(QUESTION);
	expect(child.reminders()).toHaveLength(1);
	expect(child.inputs).toHaveLength(4);
	expect(result.output).toContain("REPORT with RESULT-one");
});

it.each([true, false])("stops during the wait when its parent stops it (holdsRun %p)", async holdsRun => {
	const stop = new AbortController();
	const child = await startRun({ jobs: ["one"], idleTimeout: "none", signal: stop.signal, holdsRun });

	await child.quiet();
	stop.abort("stopped by the parent");
	const result = await child.run;

	expect(result.aborted).toBe(true);
	expect(child.inputs).toHaveLength(2);
});

it.each([true, false])(
	"asks for the report at once when a turn during the wait spends the budget (holdsRun %p)",
	async holdsRun => {
		const child = await startRun({ jobs: ["one"], idleTimeout: "none", budget: 2, holdsRun });

		await child.quiet();
		await IrcBus.global().send({ from: PARENT_ID, to: AGENT_ID, body: QUESTION });
		const result = await child.run;

		expect(child.inputs).toHaveLength(4);
		expect(child.inputs[2]).toContain(QUESTION);
		expect(child.inputs[3]).toContain("Request budget crossed");
		expect(result.output).toContain("The build still runs.");
	},
);

it("reminds again once a wait took as long as wait.idleTimeout allows", async () => {
	const child = await startRun({ jobs: ["one"], idleTimeout: "1s" });

	// The limit is a real timer in a live session, so this test takes that second.
	await child.paused(3);
	child.finish("one");
	const result = await child.run;

	expect(child.reminders()).toHaveLength(2);
	expect(child.times[2]! - child.times[1]!).toBeGreaterThanOrEqual(950);
	expect(result.output).toContain("REPORT with RESULT-one");
});

it("lets a turn that runs at the limit end before it reminds again", async () => {
	const limitMs = 7 * 60_000;
	let endWait: (() => void) | undefined;
	const setTimer = globalThis.setTimeout;
	const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		callback: () => void,
		ms?: number,
		...args: unknown[]
	) => {
		if (ms === limitMs) endWait = callback;
		return setTimer(callback, ms, ...args);
	}) as typeof setTimeout);
	cleanups.push(() => timers.mockRestore());
	const child = await startRun({
		jobs: ["one"],
		idleTimeout: "7m",
		onQuestion: async () => {
			endWait?.();
			// A run that does not wait for this turn prompts before the event loop comes round.
			await Bun.sleep(0);
		},
	});

	await child.quiet();
	expect(endWait).toBeDefined();
	await IrcBus.global().send({ from: PARENT_ID, to: AGENT_ID, body: QUESTION });
	await child.paused(3);
	expect(child.promptedMidTurn).not.toContain(true);
	await child.paused(4);
	child.finish("one");
	const result = await child.run;

	expect(child.inputs[2]).toContain(QUESTION);
	expect(child.inputs[3]).toContain(REMINDER);
	expect(child.promptedMidTurn).toEqual([false, false]);
	expect(result.output).toContain("REPORT with RESULT-one");
});
