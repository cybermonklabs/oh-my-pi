import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	type AgentLoopConfig,
	type AgentToolCall,
	agentLoop,
	type SpeculativeLaunchAuthorizer,
	type StreamFn,
} from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, Message, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSpeculativeToolExecutionConfig } from "@oh-my-pi/pi-coding-agent/speculation/host";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as parallelModule from "@oh-my-pi/pi-coding-agent/task/parallel";
import { BatchArgsScanner, TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { mockDiscovery, taskResult, taskSession, testAgent, useJobManagers } from "../helpers/Ucodingagen10";
import { fakeSession, mockCreateAgentSession } from "../helpers/ucodingagen9";

const authorizer: SpeculativeLaunchAuthorizer = {
	authorizeLaunch: async () => ({ allowed: true }),
};

/** Observable lifecycle of one mocked subagent run, keyed by agent id. */
interface SpawnEvents {
	started: PromiseWithResolvers<void>;
	aborted: PromiseWithResolvers<void>;
	release: PromiseWithResolvers<void>;
}

const args = {
	context: "ctx",
	tasks: [
		{ name: "Alpha", agent: "task", task: "Do A." },
		{ name: "Beta", agent: "task", task: "Do B." },
	],
};
const json = JSON.stringify(args);
/** Streamed through Alpha's closing brace, mid-way into Beta. */
const alphaClosed = json.slice(0, json.indexOf('{"name":"Beta"') + 10);
const toolCall: AgentToolCall = { type: "toolCall", id: "tc-spec", name: "task", arguments: {} };

describe("BatchArgsScanner", () => {
	it("surfaces items only once their object closes, ignoring braces inside strings", () => {
		const raw =
			'{"context":"shared }\\" ctx","tasks":[{"name":"A","task":"use {x} and \\"}\\""},{"name":"B","task":"b"}]}';
		const scanner = new BatchArgsScanner();
		const seen: number[] = [];
		for (let end = 1; end <= raw.length; end++) {
			scanner.feed(raw.slice(0, end));
			seen.push(scanner.items.length);
		}

		expect(scanner.context).toBe('shared }" ctx');
		expect(scanner.items).toEqual([
			{ name: "A", task: 'use {x} and "}"' },
			{ name: "B", task: "b" },
		]);
		// Each item appears exactly at the byte that closes it.
		expect(seen.indexOf(1)).toBe(raw.indexOf('"},{"name":"B"') + 1);
		expect(seen.indexOf(2)).toBe(raw.length - 3);
	});

	it("scans appended deltas exactly like the growing buffer they add up to", () => {
		const raw =
			'{"context":"shared }\\" ctx","tasks":[{"name":"A","task":"use {x} and \\"}\\""},{"name":"B","task":"b"}]}';
		for (const size of [1, 3, 7]) {
			const fed = new BatchArgsScanner();
			const appended = new BatchArgsScanner();
			for (let start = 0; start < raw.length; start += size) {
				fed.feed(raw.slice(0, start + size));
				appended.append(raw.slice(start, start + size));
				expect([appended.context, appended.items, appended.itemsOpened]).toEqual([
					fed.context,
					fed.items,
					fed.itemsOpened,
				]);
			}
		}
	});
});

describe("task speculative launch", () => {
	const spawns = new Map<string, SpawnEvents>();
	const startedIds = new Set<string>();
	const spawn = (id: string): SpawnEvents => {
		let events = spawns.get(id);
		if (!events) {
			events = {
				started: Promise.withResolvers<void>(),
				aborted: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
			};
			spawns.set(id, events);
		}
		return events;
	};

	async function openSession(): Promise<{ tool: TaskTool; manager: AsyncJobManager; session: TaskLaunchSession }> {
		const manager = createManager();
		const tool = await TaskTool.create(
			taskSession(
				{ "task.batch": true },
				{
					asyncJobManager: manager,
					getAgentId: () => null,
				},
			),
		);
		const session = await tool.speculation.stream.open({ coordinator: authorizer, parentToolCallId: toolCall.id });
		if (!session) throw new Error("expected a task launch session");
		return { tool, manager, session: session as TaskLaunchSession };
	}

	beforeEach(() => {
		mockDiscovery([testAgent()]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			const events = spawn(id);
			startedIds.add(id);
			options.signal?.addEventListener(
				"abort",
				() => {
					events.aborted.resolve();
					events.release.resolve();
				},
				{ once: true },
			);
			events.started.resolve();
			await events.release.promise;
			return taskResult(id);
		});
	});

	afterEach(() => {
		for (const events of spawns.values()) events.release.resolve();
		spawns.clear();
		startedIds.clear();
	});

	const createManager = useJobManagers();

	it("starts each item as it closes and dispatch adopts the running agents", async () => {
		const { tool, manager, session } = await openSession();

		session.update(toolCall, alphaClosed);
		await spawn("Alpha").started.promise;
		expect(startedIds.has("Beta")).toBe(false);

		session.finalize({ toolCall, args });
		await spawn("Beta").started.promise;

		const result = await tool.execute(toolCall.id, args);

		expect(executorModule.runSubprocess).toHaveBeenCalledTimes(2);
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		spawn("Alpha").release.resolve();
		spawn("Beta").release.resolve();
		await manager.getJob("Alpha")!.promise;
		await manager.getJob("Beta")!.promise;
		expect(manager.getJob("Alpha")!.status).toBe("completed");
		expect(manager.getJob("Beta")!.status).toBe("completed");
	});

	it("adopts an empty model placeholder without changing the submitted arguments", async () => {
		const { tool, manager, session } = await openSession();
		const submitted = {
			context: "ctx",
			tasks: [{ name: "Alpha", agent: "task", task: "Do A.", model: [] as string[] }],
		};
		const original = structuredClone(submitted);
		session.update(toolCall, JSON.stringify(submitted));
		await spawn("Alpha").started.promise;
		session.finalize({ toolCall, args: submitted });
		const result = await tool.execute(toolCall.id, submitted);
		expect(executorModule.runSubprocess).toHaveBeenCalledTimes(1);
		expect(submitted).toEqual(original);
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha"]);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")!.promise;
		expect(manager.getJob("Alpha")!.status).toBe("completed");
	});

	it.each([
		{
			label: "contains duplicate names",
			tasks: [
				{ name: "Alpha", task: "Do A." },
				{ name: "alpha", task: "dup" },
			],
		},
		{ label: "changes after launch", tasks: [{ ...args.tasks[0], task: "Do something else." }, args.tasks[1]] },
	])("aborts started agents when the final call $label", async ({ label, tasks }) => {
		const { session } = await openSession();
		session.update(toolCall, alphaClosed);
		await spawn("Alpha").started.promise;
		const finalArgs = { ...args, tasks };
		if (label === "changes after launch") expect(session.matchesFinalArgs(finalArgs)).toBe(false);
		session.finalize({ toolCall, args: finalArgs });

		await spawn("Alpha").aborted.promise;
		expect([...startedIds]).toEqual(["Alpha"]);
	});
});

describe("discarded speculative launch", () => {
	const createManager = useJobManagers();
	beforeEach(() => mockDiscovery([testAgent()]));

	// #22001: an agent aborted mid-turn because its call changed after launch
	// has no job and no call result, so nothing ever reports it. It must end
	// killed, not idle → parked as a resumable child that never reported back.
	it("kills the agent it started instead of leaving it resumable", async () => {
		const manager = createManager();
		const tool = await TaskTool.create(
			taskSession(
				{ "task.batch": true },
				{
					asyncJobManager: manager,
					getAgentId: () => "Main",
					agentRegistry: AgentRegistry.global(),
					agentLifecycle: () => AgentLifecycleManager.global(),
				},
			),
		);
		const session = (await tool.speculation.stream.open({
			coordinator: authorizer,
			parentToolCallId: toolCall.id,
		})) as TaskLaunchSession;

		const reading = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const fake = fakeSession({
			onPrompt: async child => {
				child.say({
					role: "assistant",
					content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src" } }],
					stopReason: "toolUse",
				});
				reading.resolve();
				await aborted.promise;
			},
			onAbort: () => aborted.resolve(),
			extra: { model: { api: "anthropic-messages" } },
		});
		mockCreateAgentSession(() => {
			AgentRegistry.global().register({
				id: "Alpha",
				displayName: "Alpha",
				kind: "sub",
				parentId: "Main",
				session: fake.session,
				status: "running",
			});
			return fake.session;
		});
		const killed = Promise.withResolvers<void>();
		AgentRegistry.global().onChange(event => {
			if (event.ref.id === "Alpha" && event.ref.status === "aborted") killed.resolve();
		});

		session.update(toolCall, alphaClosed);
		await reading.promise;
		session.finalize({
			toolCall,
			args: { ...args, tasks: [{ ...args.tasks[0], task: "Do something else." }, args.tasks[1]] },
		});
		await killed.promise;

		expect(AgentRegistry.global().get("Alpha")?.session).toBeFalsy();
		expect(AgentLifecycleManager.global().has("Alpha")).toBe(false);
		expect(fake.disposes).toBe(1);
	});
});

/** A mock-provider assistant message holding `content`. */
function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

describe("a task call with background and inline items, run by the agent loop", () => {
	const createManager = useJobManagers();
	const spawns = new Map<string, SpawnEvents>();
	const abortedIds = new Set<string>();
	const spawn = (id: string): SpawnEvents => {
		let events = spawns.get(id);
		if (!events) {
			events = {
				started: Promise.withResolvers<void>(),
				aborted: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
			};
			spawns.set(id, events);
		}
		return events;
	};
	const callId = "tc-mixed";
	const mixedArgs = {
		context: "ctx",
		tasks: [
			{ name: "Alpha", agent: "task", task: "Do A." },
			{ name: "Inline", agent: "inline", task: "Do B." },
		],
	};
	/** The start of the report the call makes before it runs its inline item. */
	const inlineReport = "Running `Inline` inline;";
	/** The start of the report the call makes from the inline run's own progress, the report adoption replays. */
	const inlineProgressReport = "Running `Inline` inline...";
	/** One progress snapshot from `id`'s run: the run keeps the last one and replays it to the owner that adopts it. */
	const progressOf = (id: string) => ({
		index: 1,
		id,
		agent: "inline",
		agentSource: "bundled" as const,
		status: "running" as const,
		task: "Do B.",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	});

	beforeEach(() => {
		mockDiscovery([testAgent(), { ...testAgent("inline"), blocking: true }]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			const events = spawn(id);
			options.signal?.addEventListener(
				"abort",
				() => {
					abortedIds.add(id);
					events.aborted.resolve();
					events.release.resolve();
				},
				{ once: true },
			);
			// A report the run makes before anything adopts it; the run keeps it for the owner that comes later.
			if (id === "Inline") options.onProgress?.(progressOf(id));
			events.started.resolve();
			await events.release.promise;
			return taskResult(id);
		});
	});

	afterEach(() => {
		for (const events of spawns.values()) events.release.resolve();
		spawns.clear();
		abortedIds.clear();
	});

	/**
	 * The provider: the task call with `callArgs`, ended only once every item runs from the stream, then a plain
	 * answer. The wait for the items has a deadline, so a run that never starts fails the row instead of hanging it.
	 */
	function callStream(callArgs: typeof mixedArgs): StreamFn {
		let calls = 0;
		return () => {
			const stream = new AssistantMessageEventStream();
			const first = calls++ === 0;
			void (async () => {
				if (!first) {
					const done = assistantMessage([{ type: "text", text: "done" }], "stop");
					stream.push({ type: "start", partial: done });
					stream.push({ type: "done", reason: "stop", message: done });
					return;
				}
				const json = JSON.stringify(callArgs);
				const streaming: ToolCall = { type: "toolCall", id: callId, name: "task", arguments: {} };
				setStreamingPartialJson(streaming, json);
				const partial = assistantMessage([streaming], "toolUse");
				const events: AssistantMessageEvent[] = [
					{ type: "start", partial },
					{ type: "toolcall_start", contentIndex: 0, partial },
					{ type: "toolcall_delta", contentIndex: 0, delta: json, partial },
				];
				for (const event of events) stream.push(event);
				// Every item runs before the call ends, so its dispatch adopts every run.
				const deadline = Promise.withResolvers<void>();
				const timer = setTimeout(deadline.resolve, 5_000);
				await Promise.race([
					Promise.all(callArgs.tasks.map(item => spawn(item.name).started.promise)),
					deadline.promise,
				]);
				clearTimeout(timer);
				const toolCall: ToolCall = { type: "toolCall", id: callId, name: "task", arguments: callArgs };
				const final = assistantMessage([toolCall], "toolUse");
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: final });
				stream.push({ type: "done", reason: "toolUse", message: final });
			})();
			return stream;
		};
	}

	/**
	 * Runs the call through the agent loop, whose update callback hands each report to `transformToolResult`, a hook
	 * of the public loop configuration. `failReport` names the start of a report the hook throws on (`failWith()`,
	 * else an Error "report hook failed"), which makes the call's `onUpdate` throw there. The returned `saw` tells
	 * whether the hook saw a report that starts with its text.
	 */
	async function runMixedCall(
		options: {
			callArgs?: typeof mixedArgs;
			failReport?: string;
			failWith?: () => unknown;
			whileRunning?: () => Promise<void>;
			onManager?: (manager: AsyncJobManager) => void;
		} = {},
	) {
		const manager = createManager();
		options.onManager?.(manager);
		const tool = await TaskTool.create(
			taskSession({ "task.batch": true }, { asyncJobManager: manager, getAgentId: () => null }),
		);
		const seen: string[] = [];
		const config: AgentLoopConfig = {
			model: createMockModel({}).model,
			convertToLlm: messages =>
				messages.filter(
					(message): message is Message =>
						message.role === "user" || message.role === "assistant" || message.role === "toolResult",
				),
			speculativeToolExecution: { enabled: true, host: authorizer },
			transformToolResult: result => {
				const first = result.content[0];
				if (first?.type !== "text") return result;
				seen.push(first.text);
				if (options.failReport && first.text.startsWith(options.failReport)) {
					throw options.failWith ? options.failWith() : new Error("report hook failed");
				}
				return result;
			},
		};
		const loop = agentLoop(
			[{ role: "user", content: "go", timestamp: Date.now() }],
			{ systemPrompt: [""], messages: [], tools: [tool] },
			config,
			undefined,
			callStream(options.callArgs ?? mixedArgs),
		);
		// The loop queues its events whether or not they are read; the messages come from its result.
		const running = loop.result();
		await options.whileRunning?.();
		const messages = await running;
		const result = messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === callId,
		);
		return { manager, result, saw: (report: string) => seen.some(text => text.startsWith(report)) };
	}

	/** Let the inline run end once it starts. */
	const finishInline = async (): Promise<void> => {
		await spawn("Inline").started.promise;
		spawn("Inline").release.resolve();
	};

	/**
	 * Whether `id`'s run is aborted within `ms`. A deadline, not a wait: the fixed call aborts the run at once, and
	 * without the fix nothing ever aborts it, so the row must fail rather than hang until the test's timeout.
	 */
	async function abortedWithin(id: string, ms: number): Promise<boolean> {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => resolve(false), ms);
		void spawn(id).aborted.promise.then(() => resolve(true));
		try {
			return await promise;
		} finally {
			clearTimeout(timer);
		}
	}

	it("stops its adopted inline run when its report before that run throws", async () => {
		const { manager, result, saw } = await runMixedCall({ failReport: inlineReport });

		expect(saw(inlineReport)).toBe(true);
		expect(result).toMatchObject({ role: "toolResult", isError: true });
		const text = JSON.stringify(result?.content);
		expect(text).toContain("report hook failed");
		// The call failed after its job started: it names the job, which runs on and reports when done.
		expect(text).toContain("(job `Alpha`)");
		// Nothing attached the inline run; without the fix it runs on with no owner.
		expect(await abortedWithin("Inline", 5_000)).toBe(true);
		// The background run belongs to its job, which the failed report does not touch.
		expect(abortedIds.has("Alpha")).toBe(false);
		expect(manager.getJob("Alpha")?.status).toBe("running");
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		expect(manager.getJob("Alpha")?.status).toBe("completed");
	}, 15_000);

	it("stops its adopted inline run when the run's last report, replayed to the call, throws", async () => {
		const { manager, result, saw } = await runMixedCall({ failReport: inlineProgressReport });

		// Attaching the run replays the report it made before the call adopted it; the hook throws on that one.
		expect(saw(inlineProgressReport)).toBe(true);
		expect(JSON.stringify(result?.content)).toContain("report hook failed");
		// The worker failed on the replay, so the run never got its owner; without the fix it runs on.
		expect(await abortedWithin("Inline", 5_000)).toBe(true);
		expect(abortedIds.has("Alpha")).toBe(false);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		expect(manager.getJob("Alpha")?.status).toBe("completed");
	}, 15_000);

	it("stops its one adopted inline run when the run's last report, replayed to the call, throws", async () => {
		const replayReport = "Running agent Inline...";
		const { result, saw } = await runMixedCall({
			callArgs: { context: "ctx", tasks: [mixedArgs.tasks[1]] },
			failReport: replayReport,
		});

		expect(saw(replayReport)).toBe(true);
		expect(result).toMatchObject({ role: "toolResult", isError: true });
		expect(JSON.stringify(result?.content)).toContain("report hook failed");
		expect(await abortedWithin("Inline", 5_000)).toBe(true);
	}, 15_000);

	it("stops one adopted inline run at once when its replayed report throws, while another goes on", async () => {
		const callArgs = {
			context: "ctx",
			tasks: [...mixedArgs.tasks, { name: "Other", agent: "inline", task: "Do C." }],
		};
		const replayReport = "Running `Inline`, `Other` inline...";
		let stoppedAtOnce: boolean | undefined;
		let otherRunning: boolean | undefined;
		const { manager, result, saw } = await runMixedCall({
			callArgs,
			failReport: replayReport,
			whileRunning: async () => {
				// The other inline run holds the call open, so only a discard at the failed attach stops this run now.
				stoppedAtOnce = await abortedWithin("Inline", 5_000);
				otherRunning = !abortedIds.has("Other");
				spawn("Other").release.resolve();
			},
		});

		expect(saw(replayReport)).toBe(true);
		expect(stoppedAtOnce).toBe(true);
		expect(otherRunning).toBe(true);
		const text = JSON.stringify(result?.content);
		expect(text).toContain("report hook failed");
		expect(text).toContain("Other output.");
		expect(abortedIds.has("Alpha")).toBe(false);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		expect(manager.getJob("Alpha")?.status).toBe("completed");
	}, 15_000);

	/** An Error whose `message` getter throws: only `errorText` turns it into text. */
	const unprintable = (): Error =>
		Object.defineProperty(new Error(), "message", {
			get() {
				throw new Error("message getter failed");
			},
		});

	/** Runs a background-only call whose manager refuses the job with `refusal()`: the call must stop the run. */
	async function expectRefusedRegistration(refusal: () => unknown, reported: string): Promise<void> {
		const { result } = await runMixedCall({
			callArgs: backgroundOnly,
			onManager: created => {
				vi.spyOn(created, "register").mockImplementation(() => {
					throw refusal();
				});
			},
		});

		expect(result).toMatchObject({ role: "toolResult", isError: true });
		expect(JSON.stringify(result?.content)).toContain(`Failed to start background task job: Alpha: ${reported}`);
		expect(await abortedWithin("Alpha", 5_000)).toBe(true);
	}

	it("stops its launched run and reports a failed start when the manager refuses its job (control)", async () => {
		await expectRefusedRegistration(() => new Error("job manager refused the job"), "job manager refused the job");
	}, 15_000);

	it("stops its launched run when the manager refuses its job with an unprintable error", async () => {
		await expectRefusedRegistration(unprintable, "[unprintable thrown value]");
	}, 15_000);

	/**
	 * The call reports the job it started, not a failed start nor `fault`: a caller that retried would run the work
	 * twice. The job keeps its run and completes. Returns the call's result text.
	 */
	async function expectJobKept(
		manager: AsyncJobManager,
		result: ToolResultMessage | undefined,
		fault: string,
	): Promise<string> {
		expect(result?.isError).not.toBe(true);
		const text = JSON.stringify(result?.content);
		expect(text).toContain("(job `Alpha`)");
		expect(text).not.toContain(fault);
		expect(abortedIds.has("Alpha")).toBe(false);
		expect(manager.getJob("Alpha")?.status).toBe("running");
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		expect(manager.getJob("Alpha")?.status).toBe("completed");
		return text;
	}

	/**
	 * Runs the call with the `failedLookup`-th lookup of Alpha's job throwing, as a remote manager's lookup does when
	 * its call times out. The first lookup is the registration's own, the second the wake-job sink's; both come after
	 * the job registered. The job owns its run from the registration, so the call names the job and the job completes.
	 * Returns the call's result text.
	 */
	async function expectJobKeptWhenLookupFails(
		failedLookup: number,
		callArgs: typeof mixedArgs,
		whileRunning?: () => Promise<void>,
	): Promise<string> {
		let registeredWhenThrown: boolean | undefined;
		const { manager, result } = await runMixedCall({
			callArgs,
			whileRunning,
			onManager: created => {
				const lookup = created.getJob.bind(created);
				let lookups = 0;
				vi.spyOn(created, "getJob").mockImplementation(jobId => {
					if (jobId !== "Alpha" || ++lookups !== failedLookup) return lookup(jobId);
					registeredWhenThrown = lookup(jobId) !== undefined;
					throw new Error("job lookup timed out");
				});
			},
		});

		expect(registeredWhenThrown).toBe(true);
		return await expectJobKept(manager, result, "job lookup timed out");
	}
	const backgroundOnly = { context: "ctx", tasks: [mixedArgs.tasks[0]] };

	/**
	 * Runs a background-only call whose first step of `steps` after the job registered throws: a lookup of the job, or
	 * a subscription to the agent registry (on a worker both are calls to the host, which can time out). Returns the
	 * step that threw, the manager and the call's result.
	 */
	async function runWithFirstStepFailing(steps: { lookup: boolean; subscribe: boolean }) {
		const registry = AgentRegistry.global();
		const subscribe = registry.onChange.bind(registry);
		let armed = false;
		let failed: string | undefined;
		const fault = (step: string): void => {
			if (!armed) return;
			armed = false;
			failed = step;
			throw new Error(`${step} timed out`);
		};
		const onChange = vi.spyOn(registry, "onChange").mockImplementation(listener => {
			if (steps.subscribe) fault("registry subscription");
			return subscribe(listener);
		});
		try {
			const { manager, result } = await runMixedCall({
				callArgs: backgroundOnly,
				onManager: created => {
					const register = created.register.bind(created);
					const lookup = created.getJob.bind(created);
					vi.spyOn(created, "register").mockImplementation((...registration) => {
						const jobId = register(...registration);
						armed = true;
						return jobId;
					});
					vi.spyOn(created, "getJob").mockImplementation(jobId => {
						if (steps.lookup) fault("job lookup");
						return lookup(jobId);
					});
				},
			});
			return { failed, manager, result };
		} finally {
			onChange.mockRestore();
		}
	}

	it("names its registered background job when the wake-job sink's registry subscription throws", async () => {
		const { failed, manager, result } = await runWithFirstStepFailing({ lookup: false, subscribe: true });

		expect(failed).toBe("registry subscription");
		await expectJobKept(manager, result, "registry subscription timed out");
	}, 15_000);

	it("names its registered background job when its first step after the registration throws", async () => {
		const { failed, manager, result } = await runWithFirstStepFailing({ lookup: true, subscribe: true });

		expect(failed).toBeDefined();
		await expectJobKept(manager, result, `${failed} timed out`);
	}, 15_000);

	it("names its registered background job when a job-change listener throws an unprintable value", async () => {
		let thrown = false;
		const { manager, result } = await runMixedCall({
			callArgs: backgroundOnly,
			onManager: created => {
				created.onJobsChanged(() => {
					if (thrown) return;
					thrown = true;
					// The manager notifies its listeners once the job exists; `String()` cannot convert this value.
					throw Object.create(null);
				});
			},
		});

		expect(thrown).toBe(true);
		await expectJobKept(manager, result, "Cannot convert");
	}, 15_000);

	it("names its background job when a report after that job started throws", async () => {
		const spawned = "Spawned agent `Alpha`";
		const { manager, result, saw } = await runMixedCall({ callArgs: backgroundOnly, failReport: spawned });

		expect(saw(spawned)).toBe(true);
		expect(result).toMatchObject({ role: "toolResult", isError: true });
		const text = JSON.stringify(result?.content);
		expect(text).toContain("report hook failed");
		// The job runs on and reports when done: a caller told only of the failure would start the work again.
		expect(text).toContain("(job `Alpha`)");
		expect(abortedIds.has("Alpha")).toBe(false);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		expect(manager.getJob("Alpha")?.status).toBe("completed");
	}, 15_000);

	it("names its background job when a report after that job started throws an unprintable error", async () => {
		const { manager, result } = await runMixedCall({
			callArgs: backgroundOnly,
			failReport: "Spawned agent `Alpha`",
			failWith: unprintable,
		});

		expect(result).toMatchObject({ role: "toolResult", isError: true });
		const text = JSON.stringify(result?.content);
		expect(text).toContain("[unprintable thrown value]");
		expect(text).toContain("(job `Alpha`)");
		expect(abortedIds.has("Alpha")).toBe(false);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		expect(manager.getJob("Alpha")?.status).toBe("completed");
	}, 15_000);

	it("keeps its background job and run when the job's running report throws an unprintable error", async () => {
		const running = "Running background task Alpha";
		const { manager, result, saw } = await runMixedCall({
			callArgs: backgroundOnly,
			failReport: running,
			failWith: unprintable,
		});

		expect(result?.isError).not.toBe(true);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		// The job reports "running" before it awaits its run's result. Without the fix that report's failure failed
		// the job and left the run going, with nothing to take its result.
		expect(saw(running)).toBe(true);
		expect(abortedIds.has("Alpha")).toBe(false);
		expect(manager.getJob("Alpha")?.status).toBe("completed");
	}, 15_000);

	it("delivers its background job's result when the job's follow-up hint fails", async () => {
		const registry = AgentRegistry.global();
		const lookup = registry.get.bind(registry);
		let armed = false;
		let thrown = 0;
		// The hint looks the agent up after the run's result; on a worker the registry is a call to main, which can fail.
		vi.spyOn(registry, "get").mockImplementation(id => {
			if (!armed || id !== "Alpha") return lookup(id);
			thrown++;
			throw new Error("agent lookup timed out");
		});
		const { manager, result } = await runMixedCall({
			callArgs: backgroundOnly,
			onManager: created => {
				created.onJobsChanged(() => {
					if (created.getJob("Alpha")?.progressText?.startsWith("Background task Alpha complete")) armed = true;
				});
			},
		});

		expect(result?.isError).not.toBe(true);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		armed = false;
		expect(thrown).toBeGreaterThan(0);
		const job = manager.getJob("Alpha");
		expect(job?.status).toBe("completed");
		expect(job?.resultText).toContain("Alpha output.");
		expect(job?.resultText).not.toContain("agent lookup timed out");
	}, 15_000);

	it("stops its launched run when the call's compare of that run's arguments throws", async () => {
		const adopt = TaskLaunchSession.prototype.adopt;
		let failed = false;
		const adoption = vi.spyOn(TaskLaunchSession.prototype, "adopt").mockImplementation(function (
			this: TaskLaunchSession,
			spawns,
		) {
			// The first read of an item's arguments, which the compare makes, throws.
			const failing = new Proxy(spawns, {
				get(target, key, receiver) {
					if (!failed && typeof key === "string" && /^\d+$/.test(key)) {
						failed = true;
						throw new Error("argument compare failed");
					}
					return Reflect.get(target, key, receiver);
				},
			});
			return adopt.call(this, failing);
		});
		try {
			const { result } = await runMixedCall({ callArgs: backgroundOnly });

			expect(failed).toBe(true);
			expect(result).toMatchObject({ role: "toolResult", isError: true });
			expect(JSON.stringify(result?.content)).toContain("argument compare failed");
			// Without the fix the session closed before the compare, so it discards nothing and the run goes on.
			expect(await abortedWithin("Alpha", 5_000)).toBe(true);
		} finally {
			adoption.mockRestore();
		}
	}, 15_000);

	it("stops its adopted inline run when the inline runner fails before it attaches that run", async () => {
		const runner = vi
			.spyOn(parallelModule, "mapWithConcurrencyLimitAllSettled")
			.mockRejectedValueOnce(new Error("inline runner failed"));
		try {
			const { manager, result } = await runMixedCall();

			expect(runner).toHaveBeenCalledTimes(1);
			expect(result).toMatchObject({ role: "toolResult", isError: true });
			const text = JSON.stringify(result?.content);
			expect(text).toContain("inline runner failed");
			expect(text).toContain("(job `Alpha`)");
			// No worker attached the inline run; without the fix it runs on with no owner.
			expect(await abortedWithin("Inline", 5_000)).toBe(true);
			expect(abortedIds.has("Alpha")).toBe(false);
			spawn("Alpha").release.resolve();
			await manager.getJob("Alpha")?.promise;
			expect(manager.getJob("Alpha")?.status).toBe("completed");
		} finally {
			runner.mockRestore();
		}
	}, 15_000);

	it("names its registered background job when the registration's lookup of that job throws", async () => {
		await expectJobKeptWhenLookupFails(1, backgroundOnly);
	}, 15_000);

	it("names its registered background job when the wake-job sink's lookup of that job throws", async () => {
		await expectJobKeptWhenLookupFails(2, backgroundOnly);
	}, 15_000);

	it("names its registered background job beside its inline item when a lookup of that job throws", async () => {
		expect(await expectJobKeptWhenLookupFails(1, mixedArgs, finishInline)).toContain("Inline output.");
	}, 15_000);

	it("runs its adopted inline run to its end when no report throws (control)", async () => {
		const { manager, result, saw } = await runMixedCall({ whileRunning: finishInline });

		expect(saw(inlineReport)).toBe(true);
		expect(saw(inlineProgressReport)).toBe(true);
		expect(result).toMatchObject({ role: "toolResult" });
		expect(result?.isError).not.toBe(true);
		expect(JSON.stringify(result?.content)).toContain("Inline output.");
		expect(abortedIds.has("Inline")).toBe(false);
		expect(abortedIds.has("Alpha")).toBe(false);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")?.promise;
		expect(manager.getJob("Alpha")?.status).toBe("completed");
	}, 15_000);

	it("runs its one adopted inline run to its end and leaves it alone when no report throws (control)", async () => {
		const { result } = await runMixedCall({
			callArgs: { context: "ctx", tasks: [mixedArgs.tasks[1]] },
			whileRunning: finishInline,
		});

		expect(result?.isError).not.toBe(true);
		expect(JSON.stringify(result?.content)).toContain("Inline output.");
		// The call gave the run to its owner, so the call's end does not stop it.
		expect(abortedIds.has("Inline")).toBe(false);
	}, 15_000);
});

describe("speculative launch authorization", () => {
	it("allows launches only under auto-allow approval without lifecycle handlers", async () => {
		const launch = { tool: { name: "task", approval: "exec" as const }, toolCall, args: { context: "ctx" } };
		const authorize = (approvalMode: string, handler?: string) => {
			const settings = Settings.isolated({ "tools.approvalMode": approvalMode });
			const session = {
				cwd: "/tmp",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
			};
			return createSpeculativeToolExecutionConfig(settings, session, {
				hasHandlers: event => event === handler,
			}).host?.authorizeLaunch(launch);
		};

		expect(await authorize("yolo")).toMatchObject({ allowed: true });
		expect(await authorize("yolo", "tool_call")).toMatchObject({ allowed: false });
		expect(await authorize("yolo", "tool_call_final")).toMatchObject({ allowed: false });
		expect(await authorize("always-ask")).toMatchObject({ allowed: false });
	});
});
