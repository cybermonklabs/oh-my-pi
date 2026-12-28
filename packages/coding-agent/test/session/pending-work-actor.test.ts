/**
 * What `ctx.pendingWork()` of the session that owns the job manager reports for its whole actor: the work and
 * deadlines of every live session sharing that manager, every subagent worker thread, and the work a session does
 * outside its turns. Each expected value comes from the test's own clock readings, a promise the test holds, or a
 * thread the test starts, never from the getter the report reads.
 */
import { afterEach, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/daemon-types";
import type { DaemonClient, DaemonOp, DaemonUnitEvent } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { describeService, startService } from "@oh-my-pi/pi-coding-agent/launch/services";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SubagentWorker } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	assistantMessage,
	compactionResult,
	emitTurnEnd,
	sonnet,
	userMessage,
	useSessionHarness,
} from "../helpers/agent-session-8";
import { until } from "../fixtures/daemon-proc-harness";

const harness = useSessionHarness();
const managers: AsyncJobManager[] = [];
const workers: SubagentWorker[] = [];
afterEach(async () => {
	for (const worker of workers.splice(0)) {
		worker.terminate();
		await worker.ended;
	}
	for (const jobs of managers.splice(0)) await jobs.dispose({ timeoutMs: 1000 });
});

function runnerFor(sessionManager: SessionManager): ExtensionRunner {
	return new ExtensionRunner([], new ExtensionRuntime(), harness.cwd, sessionManager, harness.modelRegistry);
}

/**
 * Waits out the startup probe with which a top-level session asks the daemon on this machine (none in these tests)
 * for the services an earlier process left running: the actor reads busy until it answers, and a later busy reading
 * must come from the work under test.
 */
async function boardProbed(read: () => { turnRunning: boolean }): Promise<void> {
	await until(() => (read().turnRunning ? undefined : true), "the service board's startup probe");
}

/** A top-level session that owns `jobs`, and its extension context, once its service board's startup probe ended. */
async function actor() {
	const jobs = new AsyncJobManager({});
	managers.push(jobs);
	const sessionManager = SessionManager.inMemory(harness.cwd);
	const runner = runnerFor(sessionManager);
	const { session } = harness.create({
		sessionManager,
		settings: { "launch.enabled": false },
		config: { extensionRunner: runner, ownedAsyncJobManager: jobs, agentId: "Main" },
	});
	const ctx = runner.createContext();
	await boardProbed(() => ctx.pendingWork());
	return { jobs, session, ctx };
}

/** A subagent of `jobs`'s actor on this thread, with its own extension runner. */
function subagent(jobs: AsyncJobManager, options: Parameters<typeof harness.create>[0] = {}) {
	const sessionManager = SessionManager.inMemory(harness.cwd);
	const runner = runnerFor(sessionManager);
	const created = harness.create({
		sessionManager,
		...options,
		config: {
			extensionRunner: runner,
			asyncJobManager: jobs,
			agentId: "Child",
			agentKind: "sub",
			...options.config,
		},
	});
	return { ...created, runner, ctx: runner.createContext() };
}

/** Settles every promise continuation queued so far, then one macrotask. */
async function settle(): Promise<void> {
	await Bun.sleep(0);
}

it("reports an idle subagent's live timer as the actor's next wakeup", async () => {
	const { jobs, ctx } = await actor();
	const { session: child, ctx: childCtx } = subagent(jobs);
	ctx.setTimeout(() => {}, 120_000);
	const before = Date.now();
	childCtx.setTimeout(() => {}, 60_000);
	const after = Date.now();

	const work = ctx.pendingWork();
	expect(work.turnRunning).toBe(false);
	expect(work.backgroundJobs).toBe(0);
	const wake = Date.parse(work.earliestWakeup ?? "");
	expect(wake).toBeGreaterThanOrEqual(before + 60_000);
	expect(wake).toBeLessThanOrEqual(after + 60_000);

	// A disposed subagent's timers are cleared with it: only the top-level session's remains.
	await child.dispose();
	expect(Date.parse(ctx.pendingWork().earliestWakeup ?? "")).toBeGreaterThan(after + 60_000);
});

it("reports a subagent's own turn while the top-level session is idle", async () => {
	const { jobs, ctx } = await actor();
	const started = Promise.withResolvers<void>();
	const { session: child } = harness.create({
		mock: {
			responses: [
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
		},
		config: { asyncJobManager: jobs, agentId: "Child", agentKind: "sub" },
	});
	const running = child.prompt("work");
	await started.promise;
	expect(ctx.pendingWork().turnRunning).toBe(true);

	await child.abort();
	await running.catch(() => {});
	await child.waitForIdle();
	expect(ctx.pendingWork().turnRunning).toBe(false);
});

it("counts a fired one-shot timer's callback as work until the promise it returned settles", async () => {
	const { jobs, ctx } = await actor();
	const { ctx: childCtx } = subagent(jobs);
	const began = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const returned = Promise.withResolvers<void>();
	childCtx.setTimeout(async () => {
		began.resolve();
		await release.promise;
		returned.resolve();
	}, 1);
	await began.promise;

	expect(ctx.pendingWork()).toEqual({ turnRunning: true, backgroundJobs: 0, earliestWakeup: null });

	release.resolve();
	await returned.promise;
	await settle();
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
});

it("counts an interval's running callback as work and its next tick as the actor's wakeup", async () => {
	const { jobs, ctx } = await actor();
	const { ctx: childCtx } = subagent(jobs);
	const tick = Promise.withResolvers<number>();
	const release = Promise.withResolvers<void>();
	const returned = Promise.withResolvers<void>();
	const interval = childCtx.setInterval(async () => {
		tick.resolve(Date.now());
		await release.promise;
		returned.resolve();
	}, 50);
	const tickedAt = await tick.promise;

	const work = ctx.pendingWork();
	expect(work.turnRunning).toBe(true);
	const wake = Date.parse(work.earliestWakeup ?? "");
	// The next tick is due one period after this one started; the callback read its clock just after that start.
	expect(wake).toBeGreaterThan(tickedAt + 40);
	expect(wake).toBeLessThanOrEqual(tickedAt + 50);

	childCtx.clearTimer(interval);
	release.resolve();
	await returned.promise;
	await settle();
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
});

it("keeps a disposing subagent busy until its teardown ends", async () => {
	const { jobs, ctx } = await actor();
	const { session: child, runner, ctx: childCtx } = subagent(jobs);
	const entered = Promise.withResolvers<void>();
	const teardown = Promise.withResolvers<void>();
	vi.spyOn(runner, "closeTodoBackend").mockImplementationOnce(async () => {
		entered.resolve();
		await teardown.promise;
	});
	childCtx.setTimeout(() => {}, 60_000);

	const disposing = child.dispose();
	try {
		await entered.promise;
		expect(ctx.pendingWork().turnRunning).toBe(true);
	} finally {
		teardown.resolve();
		await disposing;
	}
	await settle();
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
});

it("counts a timer callback that outlives its subagent's disposal until it settles", async () => {
	const { jobs, ctx } = await actor();
	const { session: child, ctx: childCtx } = subagent(jobs);
	const began = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const returned = Promise.withResolvers<void>();
	childCtx.setTimeout(async () => {
		began.resolve();
		await release.promise;
		returned.resolve();
	}, 1);
	await began.promise;
	await child.dispose();

	expect(ctx.pendingWork().turnRunning).toBe(true);

	release.resolve();
	await returned.promise;
	await settle();
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
});

it("counts a fired timer's callback as work until the promise-like value it returned settles", async () => {
	const { jobs, ctx } = await actor();
	const { ctx: childCtx } = subagent(jobs);
	const began = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const returned = Promise.withResolvers<void>();
	childCtx.setTimeout(() => {
		const work = (async () => {
			began.resolve();
			await release.promise;
			returned.resolve();
		})();
		// A thenable that is no native Promise, as another realm or a promise library returns.
		// oxlint-disable-next-line unicorn/no-thenable -- that thenable is the case under test
		return { then: work.then.bind(work) };
	}, 1);
	await began.promise;
	try {
		expect(ctx.pendingWork()).toEqual({ turnRunning: true, backgroundJobs: 0, earliestWakeup: null });
	} finally {
		release.resolve();
	}
	await returned.promise;
	await settle();
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
});

it("counts a returned thenable's work through the one then it gave, even if its then getter changes after one read", async () => {
	const { jobs, ctx } = await actor();
	const { ctx: childCtx } = subagent(jobs);
	const began = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const returned = Promise.withResolvers<void>();
	let reads = 0;
	childCtx.setTimeout(() => {
		const work = (async () => {
			began.resolve();
			await release.promise;
			returned.resolve();
		})();
		// `Promise.resolve` reads `then` once and follows that function; a second read finds none.
		return {
			// oxlint-disable-next-line unicorn/no-thenable -- that thenable is the case under test
			get then() {
				reads++;
				return reads === 1 ? work.then.bind(work) : undefined;
			},
		};
	}, 1);
	await began.promise;
	await settle();
	try {
		expect(reads).toBe(1);
		expect(ctx.pendingWork()).toEqual({ turnRunning: true, backgroundJobs: 0, earliestWakeup: null });
	} finally {
		release.resolve();
	}
	await returned.promise;
	await settle();
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
});

it("reports a callback whose returned value's then getter throws as the callback's error, not as pending work", async () => {
	const { jobs, ctx } = await actor();
	const errors: string[] = [];
	const { ctx: childCtx, runner } = subagent(jobs);
	runner.onError(error => errors.push(error.error));
	const ran = Promise.withResolvers<void>();
	childCtx.setTimeout(() => {
		ran.resolve();
		return {
			// oxlint-disable-next-line unicorn/no-thenable -- that thenable is the case under test
			get then(): never {
				throw new Error("then getter refused");
			},
		};
	}, 1);
	await ran.promise;
	await settle();
	expect(errors).toEqual(["then getter refused"]);
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
});

it("reports a started prompt scheduler's next prompt as the actor's wakeup, and none before it starts", async () => {
	const { session, ctx } = await actor();
	const due = Date.now() + 60_000;
	const prompt = session.scheduledPrompts.add("wake", due);
	// Inert until its host starts it: no timer is armed, so nothing wakes.
	expect(ctx.pendingWork().earliestWakeup).toBeNull();

	session.scheduledPrompts.start();
	try {
		expect(ctx.pendingWork().earliestWakeup).toBe(new Date(due).toISOString());
		session.scheduledPrompts.cancel(prompt.id);
		expect(ctx.pendingWork().earliestWakeup).toBeNull();
	} finally {
		session.scheduledPrompts.stop();
	}
});

it("reports a subagent's armed idle recap as the actor's wakeup", async () => {
	const { jobs, ctx } = await actor();
	const { session: child, agent } = subagent(jobs, {
		settings: { "recap.enabled": true, "recap.idleSeconds": 60 },
	});
	child.enableIdleMaintenance();
	const before = Date.now();
	emitTurnEnd(agent);
	await child.waitForRunEnd();
	await settle();
	const after = Date.now();

	const wake = Date.parse(ctx.pendingWork().earliestWakeup ?? "");
	expect(wake).toBeGreaterThanOrEqual(before + 60_000);
	expect(wake).toBeLessThanOrEqual(after + 60_000);
});

it("reports a subagent's armed idle compaction as the actor's wakeup", async () => {
	const { jobs, ctx } = await actor();
	const { session: child, agent } = subagent(jobs, {
		settings: {
			"recap.enabled": false,
			"compaction.idleEnabled": true,
			"compaction.idleThresholdTokens": 1,
			"compaction.idleTimeoutSeconds": 60,
		},
		messages: [userMessage("hello"), assistantMessage("hi")],
	});
	child.enableIdleMaintenance();
	const before = Date.now();
	emitTurnEnd(agent);
	await child.waitForRunEnd();
	await settle();
	const after = Date.now();

	const wake = Date.parse(ctx.pendingWork().earliestWakeup ?? "");
	expect(wake).toBeGreaterThanOrEqual(before + 60_000);
	expect(wake).toBeLessThanOrEqual(after + 60_000);
});

it("reports a subagent's next cache warm as the actor's wakeup, before its cache entry expires", async () => {
	const { jobs, ctx } = await actor();
	const warmer = new CacheWarmer({
		stream: () => {
			throw new Error("this test sends no warm request");
		},
		getPromptTokens: () => 100_000,
		getMode: () => "idle",
	});
	subagent(jobs, { config: { cacheWarmer: warmer } });
	const model = sonnet();
	// The request asks for the short tier: the warm comes before that entry expires.
	const lifetimeMs = (model.promptCache?.short ?? 0) * 1000;
	expect(lifetimeMs).toBeGreaterThan(0);

	const before = Date.now();
	warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "short" } }, () => undefined);
	const after = Date.now();
	const wake = Date.parse(ctx.pendingWork().earliestWakeup ?? "");
	expect(wake).toBeGreaterThanOrEqual(before);
	expect(wake).toBeLessThanOrEqual(after + lifetimeMs);

	warmer.cancel();
	expect(ctx.pendingWork().earliestWakeup).toBeNull();
});

it("counts a subagent's work after its turn until it settles", async () => {
	const { jobs, ctx } = await actor();
	const { session: child } = subagent(jobs);
	const tail = Promise.withResolvers<void>();
	child.trackPostPromptTaskForTests(tail.promise);
	try {
		expect(ctx.pendingWork().turnRunning).toBe(true);
	} finally {
		tail.resolve();
	}
	await child.waitForIdle();
	await settle();
	expect(ctx.pendingWork().turnRunning).toBe(false);
});

/** The streamed chat completion of one text reply. */
function chatCompletion(text: string): string {
	const base = { id: "chatcmpl-held", object: "chat.completion.chunk", created: 0, model: "held-model" };
	const frames = [
		{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	];
	return `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
}

it("counts a model request in flight on this thread as work until its response ends, whoever sent it", async () => {
	const { ctx } = await actor();
	const received = Promise.withResolvers<void>();
	const respond = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async () => {
			received.resolve();
			await respond.promise;
			return new Response(chatCompletion("pong"), { headers: { "content-type": "text/event-stream" } });
		},
	});
	try {
		const model = buildModel({
			id: "held-model",
			name: "Held Model",
			api: "openai-completions",
			provider: "held",
			baseUrl: `http://127.0.0.1:${server.port}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 256,
		} as ModelSpec<"openai-completions">);
		const reply = streamSimple(model, { messages: [userMessage("ping")] }, { apiKey: "none" });
		try {
			await received.promise;
			expect(ctx.pendingWork().turnRunning).toBe(true);
		} finally {
			respond.resolve();
			await reply.result();
		}
		await settle();
		expect(ctx.pendingWork().turnRunning).toBe(false);
	} finally {
		server.stop(true);
	}
});

it("counts an advisor's review as work after the turn it reviews has settled, until the review ends", async () => {
	const jobs = new AsyncJobManager({});
	managers.push(jobs);
	const reviewing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const heldReview: StreamFn = () => {
		const stream = new AssistantMessageEventStream();
		reviewing.resolve();
		void release.promise.then(() => {
			const message = assistantMessage([]);
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
	const { session, settings } = harness.create({
		mock: { responses: [{ content: ["answer"] }] },
		config: { ownedAsyncJobManager: jobs, agentId: "Main", advisorStreamFn: heldReview },
	});
	await boardProbed(() => session.pendingWork());
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	expect(session.setAdvisorEnabled(true)).toBe(true);
	await session.prompt("answer in one line");
	try {
		await reviewing.promise;
		await session.waitForIdle();
		expect(session.pendingWork().turnRunning).toBe(true);
	} finally {
		release.resolve();
	}
	expect(await session.waitForAdvisorCatchup(10_000)).toBe(true);
	await settle();
	expect(session.pendingWork().turnRunning).toBe(false);
});

it("counts a subagent's side turn as work until it settles", async () => {
	const { jobs, ctx } = await actor();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const heldStream: StreamFn = () => {
		const stream = new AssistantMessageEventStream();
		started.resolve();
		void release.promise.then(() => {
			const message = assistantMessage("recap");
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
	const { session: child } = subagent(jobs, {
		messages: [userMessage("hello"), assistantMessage("hi")],
		config: { sideStreamFn: heldStream },
	});
	const turn = child.runEphemeralTurn({ promptText: "Recap the session." });
	try {
		await started.promise;
		expect(ctx.pendingWork().turnRunning).toBe(true);
	} finally {
		release.resolve();
		await turn;
	}
	await settle();
	expect(ctx.pendingWork().turnRunning).toBe(false);
});

it("counts a subagent's side turn as work while it still delivers output after the subagent's disposal", async () => {
	const { jobs, ctx } = await actor();
	const delivering = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session: child } = subagent(jobs, {
		messages: [userMessage("hello"), assistantMessage("hi")],
		config: {
			sideStreamFn: () => {
				const stream = new AssistantMessageEventStream();
				const message = assistantMessage("recap");
				stream.push({ type: "start", partial: message });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "recap", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			},
		},
	});
	let settled = false;
	const turn = child
		.runEphemeralTurn({
			promptText: "Recap the session.",
			onTextDelta: async () => {
				delivering.resolve();
				await release.promise;
			},
		})
		.finally(() => {
			settled = true;
		});
	try {
		await delivering.promise;
		await child.dispose();
		await settle();
		// The consumer this test holds still has the turn's output.
		expect(settled).toBe(false);
		expect(ctx.pendingWork().turnRunning).toBe(true);
	} finally {
		release.resolve();
		await turn;
	}
	await settle();
	expect(ctx.pendingWork().turnRunning).toBe(false);
});

it("counts a subagent's manual compaction as work until it settles", async () => {
	const { jobs, ctx } = await actor();
	const began = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
		began.resolve();
		await release.promise;
		return compactionResult(preparation);
	});
	const { session: child } = subagent(jobs, {
		mock: { handler: { content: ["done"] } },
		settings: { "compaction.enabled": true, "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
		agent: { convertToLlm },
	});
	await child.prompt("first");
	await child.prompt("second");
	expect(ctx.pendingWork().turnRunning).toBe(false);

	const compacting = child.compact();
	try {
		await began.promise;
		expect(ctx.pendingWork().turnRunning).toBe(true);
	} finally {
		release.resolve();
		await compacting;
	}
	await settle();
	expect(ctx.pendingWork().turnRunning).toBe(false);
});

it("counts the top-level session's own bash command as work until it ends", async () => {
	const { session, ctx } = await actor();
	const output = Promise.withResolvers<void>();
	const running = session.executeBash("echo started; sleep 30", () => output.resolve());
	try {
		await output.promise;
		expect(ctx.pendingWork().turnRunning).toBe(true);
	} finally {
		session.abortBash();
		await running.catch(() => {});
	}
	await settle();
	expect(ctx.pendingWork().turnRunning).toBe(false);
});

it("counts each live subagent worker thread as the actor's background work until the thread stops", async () => {
	const { ctx } = await actor();
	expect(ctx.pendingWork().backgroundJobs).toBe(0);

	const worker = new SubagentWorker();
	workers.push(worker);
	// From its spawn: whatever its sessions do there, the top-level session cannot read it.
	expect(ctx.pendingWork().backgroundJobs).toBe(1);
	await worker.ready;
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 1, earliestWakeup: null });

	worker.terminate();
	// The thread stops after `terminate()` returns: until then it can still run.
	expect(ctx.pendingWork().backgroundJobs).toBe(1);
	await worker.ended;
	expect(ctx.pendingWork().backgroundJobs).toBe(0);
});

function serviceUnit(key: string, owner: string, state: UnitSnapshot["state"]): UnitSnapshot {
	const now = Date.now();
	return {
		id: `${key}-id`,
		kind: "proc",
		scope: { kind: "project", dir: harness.cwd },
		key,
		label: key,
		generation: `${key}-gen-1`,
		state,
		pids: [],
		createdAt: now,
		startedAt: now,
		restartCount: 0,
		outputBytes: 0,
		leases: 1,
		policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		supervised: true,
		owner,
	};
}

/** A daemon client double whose unit transitions the test sends itself. */
function daemonDouble(request: (operation: DaemonOp) => Promise<unknown>) {
	const unitSinks: Array<(event: DaemonUnitEvent) => void> = [];
	const client = {
		onCompletion: () => () => {},
		onNotify: () => () => {},
		onReconnect: () => () => {},
		onUnit: (sink: (event: DaemonUnitEvent) => void) => {
			unitSinks.push(sink);
			return () => {};
		},
		close() {},
		request,
	} as unknown as DaemonClient;
	const transition = (unit: UnitSnapshot) => {
		for (const sink of unitSinks) sink({ ev: "unit", unit });
	};
	return { client, transition };
}

// First of the service tests: once a daemon client is followed, the actor learns of services from its transitions.
it("counts a service an earlier process left running once the daemon on this machine names it, until it ends", async () => {
	const survivor = serviceUnit("survivor", "earlier-session", "running");
	const listed = Promise.withResolvers<void>();
	const { client, transition } = daemonDouble(async operation => {
		if (operation.op !== "list") throw new Error(`unexpected daemon op ${operation.op}`);
		listed.resolve();
		return { units: [survivor] };
	});
	vi.spyOn(daemonClient, "probeDaemon").mockResolvedValue({ close() {} } as unknown as DaemonClient);
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
	const jobs = new AsyncJobManager({});
	managers.push(jobs);
	const sessionManager = SessionManager.inMemory(harness.cwd);
	const runner = runnerFor(sessionManager);
	harness.create({
		sessionManager,
		settings: { "launch.enabled": true },
		config: { extensionRunner: runner, ownedAsyncJobManager: jobs, agentId: "Main" },
	});
	const ctx = runner.createContext();
	// Until the daemon answers, a service this process has not seen can be running.
	expect(ctx.pendingWork().turnRunning).toBe(true);

	await listed.promise;
	await settle();
	expect(ctx.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 1, earliestWakeup: null });

	transition({ ...survivor, state: "exited" });
	expect(ctx.pendingWork().backgroundJobs).toBe(0);
});

it("counts a running service held on a lease without an owner as the actor's background work until it ends", async () => {
	const { jobs, ctx } = await actor();
	const proc = Bun.spawn(["sh", "-c", "exec sleep 60"], { stdout: "ignore", stderr: "ignore" });
	const watcher = { ...serviceUnit("watcher", "child-session", "running"), pids: [proc.pid], owner: undefined };
	const { client, transition } = daemonDouble(async operation => {
		if (operation.op !== "open") throw new Error(`unexpected daemon op ${operation.op}`);
		return { unit: watcher, lease: "lease-1", created: true };
	});
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
	const tools = {
		cwd: harness.cwd,
		hasUI: false,
		getAgentId: () => "Child",
		getSessionId: () => "child-session",
		getSessionFile: () => null,
		settings: Settings.isolated({
			"launch.enabled": true,
			"launch.ownerNotifications": false,
			"launch.persist": false,
		}),
	} as unknown as ToolSession;
	subagent(jobs, { config: { evalToolSession: tools } });
	try {
		await startService(tools, { name: "watcher", command: "exec sleep 60" });
		// The daemon double's unit runs this test's own child, which is still alive.
		expect(proc.exitCode).toBeNull();
		expect(ctx.pendingWork().backgroundJobs).toBe(1);

		proc.kill();
		await proc.exited;
		transition({ ...watcher, state: "exited" });
		expect(ctx.pendingWork().backgroundJobs).toBe(0);
	} finally {
		proc.kill();
		await proc.exited;
	}
});

it("counts a live service a subagent owns as the actor's background work", async () => {
	const { jobs, ctx } = await actor();
	let state: UnitSnapshot["state"] = "running";
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue({
		onCompletion: () => () => {},
		onNotify: () => () => {},
		onReconnect: () => () => {},
		onUnit: () => () => {},
		close() {},
		request: async (operation: DaemonOp) => {
			if (operation.op !== "describe") throw new Error(`unexpected daemon op ${operation.op}`);
			return { unit: serviceUnit("watcher", "child-session", state) };
		},
	} as unknown as DaemonClient);
	const tools = {
		cwd: harness.cwd,
		hasUI: false,
		getAgentId: () => "Child",
		getSessionId: () => "child-session",
		getSessionFile: () => null,
		settings: Settings.isolated({ "launch.enabled": true }),
	} as unknown as ToolSession;
	harness.create({
		config: { asyncJobManager: jobs, agentId: "Child", agentKind: "sub", evalToolSession: tools },
	});
	expect(ctx.pendingWork().backgroundJobs).toBe(0);

	await describeService(tools, "watcher");
	expect(ctx.pendingWork().backgroundJobs).toBe(1);

	state = "exited";
	await describeService(tools, "watcher");
	expect(ctx.pendingWork().backgroundJobs).toBe(0);
});
