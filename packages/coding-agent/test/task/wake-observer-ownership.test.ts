/**
 * A kept-alive subagent goes idle with a background job of its own still running. When the job lands, the
 * session starts a turn to deliver it, and installs the turn observer for it. That turn continues the work
 * of the run whose job it is: the run is owed its answer and its reason. These rows drive the real session,
 * the real job manager and the real observer, and each runs twice — with the observer installed and without
 * it, the control that shows the sequence works when nothing competes for the turn.
 */
import { expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/launch-completion";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { attachIrcWakeTurnMonitor, runSubagentFollowUpTurn } from "@oh-my-pi/pi-coding-agent/task/executor";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { TempDir } from "@oh-my-pi/pi-utils";

const definition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" } as const;
/** The text the job's result carries into the continuation's request. */
const JOB_RESULT = "OWNED_JOB_RESULT";
/** What an operator types into the agent's session while the run waits for its job. */
const OPERATOR_PROMPT = "Independent operator prompt";

/**
 * A registered subagent whose owned job settles as the session settles its async work, so the delivery turn
 * runs inside the follow-up the test drives; `job: false` registers no job. `parentId` registers it as that
 * agent's child. `observe` installs the IRC wake-turn observer the kept-alive path installs, for a structured
 * run when `structured` is set. Before the job lands, `operatorPrompt` runs an operator's prompt as a turn of
 * its own (then `afterOperator`), and `launchCompletion` queues a supervised process's completion, so it
 * reaches the session in the same delivery batch as the job's result. `withYield` gives the agent the real
 * `yield` tool; `retry` turns on automatic retry with one quick attempt. `jobAfter` holds the owned job until
 * it settles: every settle the session starts lands the job, the one an observed operator turn starts as it
 * ends included.
 */
async function openOwnedJobSession(options: {
	dir: TempDir;
	id: string;
	observe: boolean;
	handler: MockHandler;
	job?: boolean;
	parentId?: string;
	structured?: boolean;
	operatorPrompt?: boolean;
	afterOperator?: () => Promise<void>;
	launchCompletion?: boolean;
	withYield?: boolean;
	retry?: boolean;
	jobAfter?: Promise<unknown>;
}) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled anthropic model missing");
	const mock = createMockModel({ handler: options.handler });
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const manager = new AsyncJobManager({});
	const yieldTool = options.withYield
		? new YieldTool({
				cwd: options.dir.path(),
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated(),
			})
		: undefined;
	const session = new AgentSession({
		toolRegistry: yieldTool ? new Map([["yield", yieldTool]]) : undefined,
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(options.dir.path()),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": options.retry === true,
			"retry.baseDelayMs": 80,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
			"features.unexpectedStopDetection": "none",
		}),
		modelRegistry: new ModelRegistry(auth, options.dir.join("models.yml")),
		agentId: options.id,
		asyncJobManager: manager,
	});
	if (yieldTool) await session.setActiveToolsByName(["yield"]);
	const registry = AgentRegistry.global();
	const ref = registry.register({
		id: options.id,
		displayName: options.id,
		kind: "sub",
		session,
		status: "idle",
		parentId: options.parentId,
	});
	let observations = 0;
	// The kind of each record in every batch the session opened an observation for.
	const observed: string[][] = [];
	const install = session.setIrcWakeTurnObserver.bind(session);
	vi.spyOn(session, "setIrcWakeTurnObserver").mockImplementation(observer =>
		install((records, turn) => {
			observations++;
			observed.push(records.map(record => (record.role === "custom" ? record.customType : record.role)));
			return observer?.(records, turn);
		}),
	);
	if (options.observe) {
		attachIrcWakeTurnMonitor(session, {
			id: options.id,
			agent: definition,
			structured: options.structured === true,
			storeMaskCwd: options.dir.path(),
		});
	}
	const job = Promise.withResolvers<string>();
	if (options.job !== false) {
		manager.register("bash", "owned work", () => job.promise, { id: `${options.id}Job`, ownerId: options.id });
	}
	const settle = session.settleAsyncWork.bind(session);
	let interleaved = false;
	vi.spyOn(session, "settleAsyncWork").mockImplementation(async () => {
		if (!interleaved) {
			interleaved = true;
			if (options.operatorPrompt) {
				expect(await session.prompt(OPERATOR_PROMPT, { attribution: "user" })).toBe(true);
				await options.afterOperator?.();
			}
			if (options.launchCompletion) {
				const owner = session.sessionManager.getSessionId();
				void session.queueLaunchCompletion({
					event: "daemon-completed",
					completionId: "launch-completion-1",
					owner,
					daemon: {
						name: "daemon-fixture",
						id: "daemon-fixture-id",
						state: "exited",
						createdAt: 1,
						startedAt: 1,
						exitedAt: 2,
						exitCode: 0,
						restartCount: 0,
						outputBytes: 0,
						owner,
						persist: false,
						detached: false,
					},
				});
			}
		}
		await options.jobAfter;
		job.resolve(JOB_RESULT);
		return settle();
	});
	return {
		session,
		mock,
		model,
		observations: () => observations,
		observed: () => observed,
		async close() {
			registry.unregister(options.id, ref);
			await session.dispose();
			auth.close();
			vi.restoreAllMocks();
		},
	};
}

/** Whether the request this call made carries the owned job's result. */
function sawJobResult(mock: MockModel): boolean {
	return mock.calls.some(call => JSON.stringify(call.context.messages).includes(JOB_RESULT));
}

const PROVIDER_FAILURE = "401 Unauthorized from the owned job's continuation";

it.each([false, true])(
	"reports the provider failure of the turn that delivered its own job (observer installed: %s)",
	async observe => {
		await using dir = await TempDir.create("@pi-owned-continuation-");
		const id = observe ? "OwnedJobObserved" : "OwnedJobControl";
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe,
			handler: context =>
				JSON.stringify(context.messages.at(-1)).includes(JOB_RESULT)
					? { stopReason: "error", errorMessage: PROVIDER_FAILURE }
					: {
							content: [
								{ type: "thinking", thinking: "Waiting for the job", thinkingSignature: "mock-signature" },
							],
						},
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(sawJobResult(owned.mock)).toBe(true);
			expect(owned.observations()).toBe(observe ? 1 : 0);
			// The failure of the run's own continuation, not silence.
			expect(result.error ?? "").toContain(PROVIDER_FAILURE);
			expect(result.endedEmpty ?? false).toBe(false);
			expect(result.exitCode).toBe(1);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

const RECOVERED = "The continuation read the owned job's result.";

it.each([false, true])(
	"retires a route stop when its own job's continuation reaches the provider (observer installed: %s)",
	async observe => {
		await using dir = await TempDir.create("@pi-owned-route-");
		const id = observe ? "OwnedRouteObserved" : "OwnedRouteControl";
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe,
			handler: context => ({
				content: [
					JSON.stringify(context.messages).includes(JOB_RESULT)
						? RECOVERED
						: "Initial report before the background work finished.",
				],
			}),
		});
		let routeCalls = 0;
		owned.session.agent.setRouteHook(async () =>
			++routeCalls === 1
				? {
						blocked: {
							code: "model_cooldown",
							reason: "The first route was cooling",
							retryable: true,
							route: "anthropic/claude-sonnet-4-5",
						},
					}
				: { model: owned.model },
		);
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(sawJobResult(owned.mock)).toBe(true);
			expect(owned.observations()).toBe(observe ? 1 : 0);
			expect(result.output).toBe(RECOVERED);
			expect(result.error ?? "").not.toContain("cooling");
			expect(result.exitCode).toBe(0);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

it.each([false, true])(
	"keeps the provider failure that ended it when the caller stops it afterwards (caller stops: %s)",
	async stops => {
		await using dir = await TempDir.create("@pi-stop-after-failure-");
		const id = stops ? "StopAfterFailure" : "FailureControl";
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: false,
			handler: () => ({ stopReason: "error", errorMessage: PROVIDER_FAILURE }),
		});
		const caller = new AbortController();
		owned.session.subscribe(event => {
			// The stop lands after the turn the provider failed has ended, which is
			// where an operator's `Esc` or a parent's cancel usually arrives.
			if (stops && event.type === "agent_end") caller.abort("Operator stopped the run after the failure");
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
				signal: caller.signal,
			});

			// The failure is what ended the work, so it is what the parent reads;
			// "cancelled" would say only that somebody noticed.
			expect(result.error ?? "").toContain(PROVIDER_FAILURE);
			expect(result.aborted ?? false).toBe(false);
			expect(result.exitCode).toBe(1);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

// Sol review round two (2026-12-29), finding 1, first order: a supervised process's completion and the
// run's own job result reach the idle session in one delivery batch. Neither asks the agent for anything
// new, so the turn still continues the run that owns the job, and the run is owed its failure. The `false`
// arm is the control: the same batch with no observer installed. The same row without the launch
// completion is the first row of this file.
it.each([false, true])(
	"reports the provider failure of its job's turn when a launch completion shares the batch (observer installed: %s)",
	async observe => {
		await using dir = await TempDir.create("@pi-owned-mixed-batch-");
		const id = observe ? "MixedBatchObserved" : "MixedBatchControl";
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe,
			launchCompletion: true,
			handler: context =>
				JSON.stringify(context.messages.at(-1)).includes(JOB_RESULT)
					? { stopReason: "error", errorMessage: PROVIDER_FAILURE }
					: {
							content: [
								{ type: "thinking", thinking: "Waiting for the job", thinkingSignature: "mock-signature" },
							],
						},
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(sawJobResult(owned.mock)).toBe(true);
			// Both deliveries opened the one observation together.
			expect(owned.observed().map(kinds => kinds.toSorted())).toEqual(
				observe ? [[ASYNC_RESULT_MESSAGE_TYPE, LAUNCH_COMPLETION_MESSAGE_TYPE].toSorted()] : [],
			);
			expect(result.error ?? "").toContain(PROVIDER_FAILURE);
			expect(result.endedEmpty ?? false).toBe(false);
			expect(result.exitCode).toBe(1);
			expect(formatTaskResultSummary(result, { totalDurationMs: result.durationMs })).toContain(PROVIDER_FAILURE);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

// Sol review round two, finding 1, second order: an operator's prompt runs its own turn while the run waits
// for its job, and its observation stays open while the session settles async work. The job's result then
// arrives alone, and the session opens no second observation because one is still open. The turn that
// delivers the job is still the run's, and the run reports its failure. The `false` arm is the control:
// with no operator turn, the job's delivery opens the observation itself.
it.each([false, true])(
	"keeps its job's continuation when an operator's turn ran while it waited (operator prompt: %s)",
	async operatorPrompt => {
		await using dir = await TempDir.create("@pi-owned-operator-turn-");
		const id = operatorPrompt ? "OperatorTurnFirst" : "OperatorTurnControl";
		const reason = "401 Unauthorized during the job-only continuation";
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			operatorPrompt,
			handler: context =>
				JSON.stringify(context.messages.at(-1)).includes(JOB_RESULT)
					? { stopReason: "error", errorMessage: reason }
					: { content: [{ type: "thinking", thinking: "Still working", thinkingSignature: "mock-signature" }] },
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			// The operator's turn opened the only observation; the job's delivery came after it, alone.
			expect(owned.observed()).toEqual(operatorPrompt ? [["user"]] : [[ASYNC_RESULT_MESSAGE_TYPE]]);
			expect(owned.mock.calls.some(call => JSON.stringify(call.context.messages.at(-1)).includes(JOB_RESULT))).toBe(
				true,
			);
			expect(result.error ?? "").toContain(reason);
			expect(result.exitCode).toBe(1);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

// Sol review round two, finding 2: while a structured run waits for its job, an operator's prompt gets an
// answer that happens to fit the run's schema. That answer is the operator's turn's, not the run's, so the
// run that never yielded must not fall back on it. The `false` arm is the control: with no operator turn
// the run that never yielded fails.
it.each([false, true])(
	"does not return an operator turn's answer as a structured run's result (operator prompt: %s)",
	async operatorPrompt => {
		await using dir = await TempDir.create("@pi-foreign-structured-");
		const id = operatorPrompt ? "ForeignStructured" : "ForeignStructuredControl";
		const foreignAnswer = "unrelated operator result";
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			structured: true,
			operatorPrompt,
			handler: context =>
				JSON.stringify(context.messages.at(-1)).includes(OPERATOR_PROMPT)
					? { content: [JSON.stringify({ evidence: foreignAnswer })] }
					: { content: [{ type: "thinking", thinking: "Still working", thinkingSignature: "mock-signature" }] },
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: true,
				storeMaskCwd: dir.path(),
				outputSchema: { type: "object", properties: { evidence: { type: "string" } }, required: ["evidence"] },
				outputSchemaMode: "strict",
			});

			// The operator's turn did answer with the schema-shaped payload.
			expect(
				owned.mock.calls.some(call => JSON.stringify(call.context.messages.at(-1)).includes(OPERATOR_PROMPT)),
			).toBe(operatorPrompt);
			expect(result.output ?? "").not.toContain(foreignAnswer);
			expect(result.exitCode).toBe(1);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

// Found while closing finding 1: the operator's turn ends on an empty stop, and the session goes on with
// that turn itself — an empty-stop retry its own handlers schedule while the turn's observation is still
// open. That continuation carries no records, so it is still the operator's turn, not a delivery to the
// run waiting for its job, and the run does not return the answer it gives. The `false` arm is the
// control: the operator's turn answers at once, with no continuation.
it.each([false, true])(
	"does not return the answer of an operator turn's own continuation as its result (continuation: %s)",
	async continuation => {
		await using dir = await TempDir.create("@pi-operator-continuation-");
		const id = continuation ? "OperatorContinuation" : "OperatorContinuationControl";
		const operatorAnswer = "The operator's turn answered this.";
		let operatorRequests = 0;
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			operatorPrompt: true,
			handler: context => {
				const conversation = JSON.stringify(context.messages);
				if (conversation.includes(OPERATOR_PROMPT) && !conversation.includes(JOB_RESULT)) {
					operatorRequests++;
					// An empty stop: the session retries it with a reminder of its own.
					if (continuation && operatorRequests === 1) return { content: [] };
					return { content: [operatorAnswer] };
				}
				return { content: [{ type: "thinking", thinking: "Still working", thinkingSignature: "mock-signature" }] };
			},
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(operatorRequests).toBe(continuation ? 2 : 1);
			// The operator's turn opened the only observation; its continuation opened none.
			expect(owned.observed()).toEqual([["user"]]);
			expect(sawJobResult(owned.mock)).toBe(true);
			expect(result.output ?? "").not.toContain(operatorAnswer);
			expect(result.endedEmpty).toBe(true);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

// Sol review round two, finding 3: a follow-up whose turn ended with its answer has answered, and a caller's
// stop that lands after it does not make the run a cancelled one. The `false` arm is the control: the same
// follow-up with no stop.
it.each([false, true])(
	"returns the answer of a follow-up the caller stopped after it answered (caller stops: %s)",
	async stops => {
		await using dir = await TempDir.create("@pi-accepted-follow-up-");
		const id = stops ? "AnsweredThenStopped" : "AnsweredControl";
		const answer = "The assignment is complete.";
		const owned = await openOwnedJobSession({ dir, id, observe: false, handler: () => ({ content: [answer] }) });
		const caller = new AbortController();
		owned.session.subscribe(event => {
			if (stops && event.type === "agent_end") caller.abort("Operator stopped the run after its report");
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
				signal: caller.signal,
			});

			expect(caller.signal.aborted).toBe(stops);
			expect(result.output).toBe(answer);
			expect(result.aborted ?? false).toBe(false);
			expect(result.exitCode).toBe(0);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

// Sol review round two, finding 5: a run ends empty, and before the parent's summary renders the agent has
// started another turn, so the registry reads it `running`. A message still reaches it — the bus injects
// into the turn in flight — so the summary must give the resume address, not tell the parent to dispatch
// the work again. The `false` arm is the control: the agent is idle when the summary renders.
it.each([false, true])(
	"names the resume address when the agent started another turn before the summary (another turn: %s)",
	async running => {
		await using dir = await TempDir.create("@pi-busy-summary-");
		const id = running ? "BusySummary" : "IdleSummary";
		const nextTurn = Promise.withResolvers<void>();
		const finishNext = Promise.withResolvers<void>();
		let operator: Promise<boolean> | undefined;
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: false,
			handler: async context => {
				if (JSON.stringify(context.messages.at(-1)).includes(OPERATOR_PROMPT)) {
					nextTurn.resolve();
					await finishNext.promise;
				}
				return {
					content: [{ type: "thinking", thinking: "No final message yet", thinkingSignature: "mock-signature" }],
				};
			},
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
			});
			expect(result.endedEmpty).toBe(true);
			owned.session.addDisposer(AgentRegistry.global().syncSessionStatus(id, owned.session));
			if (running) {
				operator = owned.session.prompt(OPERATOR_PROMPT, { attribution: "user" });
				await nextTurn.promise;
			}
			expect(AgentRegistry.global().get(id)?.status).toBe(running ? "running" : "idle");
			expect(AgentLifecycleManager.global().messageReachability(id)).toBe("live");

			const summary = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });

			expect(summary).toContain(`write agent://${id}`);
			if (running) {
				// What the summary promises holds while the other turn runs: the bus injects the message
				// into it. The bus is bound to this test's registry, as the process-global one may follow
				// another file's.
				const receipt = await new IrcBus().send({ from: "Parent", to: id, body: "Please resume the assignment." });
				expect(receipt.outcome).toBe("injected");
			}
		} finally {
			finishNext.resolve();
			await operator;
			await owned.close();
		}
	},
	30_000,
);

// Sol review round two, finding 1, the drive's half: the follow-up finds an operator's turn streaming when it
// sends its prompt, and that turn ends before the session admits the prompt. The turn the session then runs
// is the follow-up's own, though the operator's turn was the last to take an owner, so the follow-up reads
// that turn's answer as its own: it returns it, sends no reminder for a turn it missed, and returns nothing
// of the operator's. The `false` arm is the control: no operator turn, so the session is idle when the
// follow-up sends its prompt.
it.each([false, true])(
	"reads its own turn when the session admits its prompt after an operator's turn (operator turn: %s)",
	async operatorTurn => {
		await using dir = await TempDir.create("@pi-prompt-after-operator-");
		const id = operatorTurn ? "PromptAfterOperator" : "PromptAfterOperatorControl";
		const operatorAnswer = "The operator's turn answered this.";
		const driveAnswer = "The follow-up's own turn answered this.";
		const operatorStreaming = Promise.withResolvers<void>();
		const releaseOperator = Promise.withResolvers<void>();
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			job: false,
			handler: async context => {
				if (!JSON.stringify(context.messages.at(-1)).includes(OPERATOR_PROMPT)) return { content: [driveAnswer] };
				operatorStreaming.resolve();
				await releaseOperator.promise;
				return { content: [operatorAnswer] };
			},
		});
		const { session } = owned;
		let operator: Promise<boolean> | undefined;
		// The operator's prompt goes in after the follow-up found the session idle, before it attaches.
		const setItems = session.setWorkPoolYieldItems.bind(session);
		vi.spyOn(session, "setWorkPoolYieldItems").mockImplementation(async items => {
			await setItems(items);
			if (!operatorTurn || operator) return;
			operator = session.prompt(OPERATOR_PROMPT, { attribution: "user" });
			await operatorStreaming.promise;
		});
		// The follow-up's prompt goes in while the operator's turn streams; that turn ends before the session
		// admits it, as when the turn ends during the prompt's own setup.
		const prompt = session.prompt.bind(session);
		const drivePrompts: boolean[] = [];
		vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
			if (options?.runToken === undefined) return prompt(text, options);
			// Whether the session was streaming when each of the follow-up's prompts went in.
			drivePrompts.push(session.isStreaming);
			if (drivePrompts.length === 1 && operator) {
				releaseOperator.resolve();
				await operator;
				await session.waitForIdle();
			}
			return prompt(text, options);
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(result.output).toBe(driveAnswer);
			expect(result.endedEmpty ?? false).toBe(false);
			expect(result.exitCode).toBe(0);
			// One prompt, sent while the operator's turn streamed: the turn it got answered, so no reminder followed.
			expect(drivePrompts).toEqual([operatorTurn]);
			// The operator's turn opened the only observation.
			expect(owned.observed()).toEqual(operatorTurn ? [["user"]] : []);
		} finally {
			releaseOperator.resolve();
			await operator;
			await owned.close();
		}
	},
	30_000,
);

// The other side of finding 1: with no observer installed — a first run is driven before the kept-alive
// path installs one — nobody else reports an operator's turn, so it stays with the run reading the session,
// as every turn did before turns had owners. The answer it gave while the run waited for its job is then the
// run's report, not a turn nobody reads, which would end the run with no final message. The `false` arm is
// the control: with no operator turn, the job's silent continuation leaves the run with nothing to return.
it.each([false, true])(
	"returns the answer of an operator's turn no observer reports (operator prompt: %s)",
	async operatorPrompt => {
		await using dir = await TempDir.create("@pi-unobserved-operator-");
		const id = operatorPrompt ? "UnobservedOperator" : "UnobservedOperatorControl";
		const operatorAnswer = "The operator's turn answered while the run waited.";
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: false,
			operatorPrompt,
			handler: context =>
				JSON.stringify(context.messages.at(-1)).includes(OPERATOR_PROMPT)
					? { content: [operatorAnswer] }
					: { content: [{ type: "thinking", thinking: "Still working", thinkingSignature: "mock-signature" }] },
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Do the work",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(sawJobResult(owned.mock)).toBe(true);
			expect(owned.observations()).toBe(0);
			expect(result.endedEmpty ?? false).toBe(!operatorPrompt);
			if (operatorPrompt) {
				expect(result.output).toBe(operatorAnswer);
				expect(result.exitCode).toBe(0);
			} else {
				expect(result.exitCode).toBe(1);
			}
		} finally {
			await owned.close();
		}
	},
	30_000,
);

// The wake's own half of finding 1: the observer's monitor is given the owner the session named for the
// wake turn as it admitted it, so it reads that turn. A parent's message wakes the agent and the turn's
// request fails; the job the parent waits on carries that failure, not a turn that merely said nothing. The
// `false` arm is the control: the same wake answers, and the job carries the answer.
it.each([false, true])(
	"reports the provider failure of the turn its parent's message woke (wake turn fails: %s)",
	async fails => {
		await using dir = await TempDir.create("@pi-parent-wake-failure-");
		const id = fails ? "ParentWakeFails" : "ParentWakeAnswers";
		const failure = "401 Unauthorized in the wake turn";
		const answer = "The assignment is on track.";
		const requested = Promise.withResolvers<void>();
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			job: false,
			parentId: "WakeParent",
			handler: () => {
				requested.resolve();
				return fails ? { stopReason: "error", errorMessage: failure } : { content: [answer] };
			},
		});
		try {
			// The bus is bound to this test's registry, as the process-global one may follow another file's.
			const receipt = await new IrcBus().send({ from: "WakeParent", to: id, body: "Status of the assignment?" });
			expect(receipt.outcome).toBe("woken");
			// The parent's job is registered as the wake turn opens, before its request.
			await requested.promise;
			const job = owned.session.asyncJobManager?.getJob(id);
			expect(job?.ownerId).toBe("WakeParent");
			await job?.promise.catch(() => undefined);

			expect(owned.observed()).toEqual([["irc:incoming"]]);
			expect(job?.status).toBe(fails ? "failed" : "completed");
			if (fails) expect(job?.errorText ?? "").toContain(failure);
			else expect(job?.resultText ?? "").toContain(answer);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

/** A turn that says nothing: the run goes on waiting. */
const silentTurn = {
	content: [{ type: "thinking" as const, thinking: "Still working", thinkingSignature: "mock-signature" }],
};
const evidenceSchema = {
	type: "object",
	properties: { evidence: { type: "string" } },
	required: ["evidence"],
} as const;

// The rows below each run an operator's turn, under a token of its own, while a drive waits on the same
// session; the control arm runs the same sequence with the operator's turn doing nothing the drive could take.

it.each([false, true])(
	"a structured drive does not take the yield an operator's turn gave (operator yields: %s)",
	async operatorYields => {
		await using dir = await TempDir.create("@pi-foreign-yield-");
		const id = operatorYields ? "ForeignYield" : "ForeignYieldControl";
		const foreign = "OPERATOR_TERMINAL_PAYLOAD";
		const seen: Array<{ own: boolean; failed: boolean }> = [];
		let driveOwner: object | undefined;
		let operatorOwner: object | undefined;
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			operatorPrompt: true,
			structured: true,
			withYield: true,
			handler: context => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes("Run the structured drive")) driveOwner = owned.session.liveTurnOwner();
				if (last.includes(OPERATOR_PROMPT)) {
					operatorOwner = owned.session.liveTurnOwner();
					if (operatorYields) {
						return {
							content: [
								{
									type: "toolCall",
									id: "foreign-yield",
									name: "yield",
									arguments: { data: { evidence: foreign } },
								},
							],
							stopReason: "toolUse",
						};
					}
				}
				return silentTurn;
			},
		});
		const unsubscribe = owned.session.subscribe(event => {
			if (event.type === "tool_execution_end" && event.toolName === "yield") {
				seen.push({ own: owned.session.liveTurnOwner() === driveOwner, failed: event.isError === true });
			}
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Run the structured drive",
				structured: true,
				outputSchema: evidenceSchema,
				outputSchemaMode: "strict",
				storeMaskCwd: dir.path(),
			});

			expect(driveOwner).toBeDefined();
			expect(operatorOwner).toBeDefined();
			expect(operatorOwner).not.toBe(driveOwner);
			expect(seen).toEqual(operatorYields ? [{ own: false, failed: false }] : []);
			expect(JSON.stringify({ output: result.output, data: result.structuredOutput?.data })).not.toContain(foreign);
			expect(result.exitCode).toBe(1);
		} finally {
			unsubscribe();
			await owned.close();
		}
	},
	30_000,
);

it.each([false, true])(
	"a turn that delivers a job goes to the run that started the job (operator's job: %s)",
	async operatorJob => {
		await using dir = await TempDir.create("@pi-operator-job-");
		const id = operatorJob ? "OperatorJob" : "OperatorJobControl";
		const foreignJob = "OPERATOR_JOB_COMPLETED";
		const report = "DELIVERY_ANSWER_FROM_JOB";
		const job = Promise.withResolvers<string>();
		const delivered = Promise.withResolvers<void>();
		let driveOwner: object | undefined;
		let operatorOwner: object | undefined;
		let deliveryOwner: object | undefined;
		let inDelivery = false;
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			operatorPrompt: true,
			// The operator's job lands, and its delivery turn ends, before the drive's own job lands, so that turn
			// delivers the operator's job alone.
			jobAfter: operatorJob ? delivered.promise : undefined,
			afterOperator: operatorJob
				? async () => {
						job.resolve(foreignJob);
						await delivered.promise;
					}
				: undefined,
			handler: context => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes("Drive the original job")) driveOwner = owned.session.liveTurnOwner();
				if (last.includes(OPERATOR_PROMPT)) {
					operatorOwner = owned.session.liveTurnOwner();
					if (operatorJob) {
						owned.session.asyncJobManager?.register("bash", "operator work", () => job.promise, {
							id: `${id}OperatorJob`,
							ownerId: id,
						});
					}
				}
				if (last.includes(operatorJob ? foreignJob : JOB_RESULT)) {
					inDelivery = true;
					deliveryOwner = owned.session.liveTurnOwner();
					return { content: [report] };
				}
				return silentTurn;
			},
		});
		const unsubscribe = owned.session.subscribe(event => {
			if (event.type === "agent_end" && inDelivery) delivered.resolve();
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Drive the original job",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(driveOwner).toBeDefined();
			expect(operatorOwner).toBeDefined();
			expect(operatorOwner).not.toBe(driveOwner);
			expect(inDelivery).toBe(true);
			expect(deliveryOwner).toBe(operatorJob ? operatorOwner : driveOwner);
			if (operatorJob) expect(result.output).not.toContain(report);
			else expect(result.output).toContain(report);
		} finally {
			unsubscribe();
			job.resolve(foreignJob);
			delivered.resolve();
			await owned.close();
		}
	},
	30_000,
);

it.each([false, true])(
	"a restore does not take an operator's turn already in flight (operator races it: %s)",
	async races => {
		await using dir = await TempDir.create("@pi-restore-race-");
		const id = races ? "RestoreRace" : "RestoreRaceControl";
		const restorePrompt = "Recover the interrupted task";
		const restored = "RESTORE_ANSWER";
		const unrelated = "UNRELATED_OPERATOR_ANSWER";
		const operatorStarted = Promise.withResolvers<void>();
		const releaseOperator = Promise.withResolvers<void>();
		let operatorOwner: object | undefined;
		let ownerAtRestore: object | undefined;
		let streamingAtRestore: boolean | undefined;
		let scheduled: boolean | undefined;
		let operatorPrompt: Promise<boolean> | undefined;
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			job: false,
			handler: async context => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes(OPERATOR_PROMPT)) {
					operatorOwner = owned.session.liveTurnOwner();
					operatorStarted.resolve();
					await releaseOperator.promise;
					return { content: [unrelated] };
				}
				if (last.includes(restorePrompt)) return { content: [restored] };
				return silentTurn;
			},
		});
		const session = owned.session;
		const pending = { role: "user" as const, content: restorePrompt, timestamp: Date.now() };
		session.sessionManager.appendMessage(pending);
		session.agent.replaceMessages([pending]);
		// The operator's prompt starts streaming after the drive found the session idle and before it restores.
		const setWorkPoolYieldItems = session.setWorkPoolYieldItems.bind(session);
		vi.spyOn(session, "setWorkPoolYieldItems").mockImplementation(async items => {
			await setWorkPoolYieldItems(items);
			if (races && !operatorPrompt) {
				operatorPrompt = session.prompt(OPERATOR_PROMPT, { attribution: "user" });
				await operatorStarted.promise;
			}
		});
		const restoreInterruptedTurn = session.restoreInterruptedTurn.bind(session);
		vi.spyOn(session, "restoreInterruptedTurn").mockImplementation(async options => {
			ownerAtRestore = session.liveTurnOwner();
			streamingAtRestore = session.isStreaming;
			scheduled = await restoreInterruptedTurn(options);
			releaseOperator.resolve();
			return scheduled;
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Restore the worker",
				restore: true,
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(streamingAtRestore).toBe(races);
			expect(scheduled).toBe(!races);
			if (races) {
				expect(operatorOwner).toBeDefined();
				expect(ownerAtRestore).toBe(operatorOwner);
				expect(result.output).not.toContain(unrelated);
			} else {
				expect(result.output).toContain(restored);
			}
		} finally {
			releaseOperator.resolve();
			await operatorPrompt?.catch(() => undefined);
			await owned.close();
		}
	},
	30_000,
);

it.each([false, true])(
	"a retry keeps the run's token through its backoff (parent message during the backoff: %s)",
	async wake => {
		await using dir = await TempDir.create("@pi-retry-backoff-");
		const id = wake ? "RetryBackoffWake" : "RetryBackoffControl";
		const parent = "RetryBackoffParent";
		const failure = "503 overloaded_error: Service temporarily unavailable";
		const answer = "RETRY_RECOVERED_ANSWER";
		const note = "PARENT_MESSAGE_DURING_RETRY";
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const requests: Array<{ owner: object | undefined; messages: string }> = [];
		const retries: string[] = [];
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			job: false,
			parentId: parent,
			retry: true,
			handler: context => {
				requests.push({ owner: owned.session.liveTurnOwner(), messages: JSON.stringify(context.messages) });
				return requests.length === 1 ? { stopReason: "error", errorMessage: failure } : { content: [answer] };
			},
		});
		const unsubscribe = owned.session.subscribe(event => {
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retries.push(event.type);
		});
		const wait = scheduler.wait.bind(scheduler);
		let held = false;
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
			if (!held && retries.includes("auto_retry_start")) {
				held = true;
				entered.resolve();
				await release.promise;
			}
			await wait(delay, options);
		});
		const drive = runSubagentFollowUpTurn({
			id,
			agent: definition,
			message: "Run the retry",
			structured: false,
			storeMaskCwd: dir.path(),
		});
		try {
			await Promise.race([entered.promise, drive]);
			const wasFinishing = owned.session.isFinishingTurn();
			if (wake && held) await new IrcBus().send({ from: parent, to: id, body: note });
			release.resolve();
			const result = await drive;

			expect(held).toBe(true);
			expect(wasFinishing).toBe(true);
			expect(requests).toHaveLength(2);
			expect(requests[0]?.owner).toBeDefined();
			expect(requests[1]?.owner).toBe(requests[0]?.owner);
			expect(retries).toEqual(["auto_retry_start", "auto_retry_end"]);
			expect(requests.some(call => call.messages.includes(note))).toBe(wake);
			expect(result.output).toContain(answer);
		} finally {
			release.resolve();
			await drive.catch(() => undefined);
			unsubscribe();
			await owned.close();
		}
	},
	30_000,
);

it.each([false, true])(
	"a cancelled drive salvages none of an operator's answer (operator answered: %s)",
	async answered => {
		await using dir = await TempDir.create("@pi-cancel-salvage-");
		const id = answered ? "ForeignSalvage" : "ForeignSalvageControl";
		const foreign = "OPERATOR_ANSWER_NOT_FOR_THE_CANCELLED_DRIVE";
		const caller = new AbortController();
		let driveOwner: object | undefined;
		let operatorOwner: object | undefined;
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			operatorPrompt: true,
			handler: context => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes("Start the drive")) driveOwner = owned.session.liveTurnOwner();
				if (last.includes(OPERATOR_PROMPT)) {
					operatorOwner = owned.session.liveTurnOwner();
					if (answered) return { content: [foreign] };
				}
				return silentTurn;
			},
			afterOperator: async () => {
				caller.abort("Caller stopped the drive while waiting for its job");
			},
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Start the drive",
				signal: caller.signal,
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(driveOwner).toBeDefined();
			expect(operatorOwner).toBeDefined();
			expect(operatorOwner).not.toBe(driveOwner);
			expect(result.aborted).toBe(true);
			expect(result.output ?? "").not.toContain(foreign);
		} finally {
			await owned.close();
		}
	},
	30_000,
);

it.each([false, true])(
	"an operator's rejected yields do not count against a structured drive (operator yields: %s)",
	async operatorYields => {
		await using dir = await TempDir.create("@pi-foreign-yield-errors-");
		const id = operatorYields ? "ForeignYieldErrors" : "ForeignYieldErrorsControl";
		let rejected = 0;
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			operatorPrompt: true,
			structured: true,
			withYield: true,
			handler: context => {
				const last = JSON.stringify(context.messages.at(-1));
				if (operatorYields && last.includes(OPERATOR_PROMPT)) {
					// As many rejected calls as stop a run that makes them (MAX_YIELD_TOOL_ERRORS).
					return {
						content: Array.from({ length: 6 }, (_, index) => ({
							type: "toolCall" as const,
							id: `rejected-yield-${index}`,
							name: "yield",
							arguments: { unsupported: index },
						})),
						stopReason: "toolUse",
					};
				}
				return silentTurn;
			},
		});
		const unsubscribe = owned.session.subscribe(event => {
			if (event.type === "tool_execution_end" && event.toolName === "yield" && event.isError) rejected++;
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Run the structured drive",
				structured: true,
				outputSchema: evidenceSchema,
				outputSchemaMode: "strict",
				storeMaskCwd: dir.path(),
			});

			expect(rejected).toBe(operatorYields ? 6 : 0);
			expect(JSON.stringify(result)).not.toContain("invalid yield results");
		} finally {
			unsubscribe();
			await owned.close();
		}
	},
	30_000,
);

it.each([false, true])(
	"a delivery that also carries the drive's job, its start unseen, stays with the drive (operator's job in the batch: %s)",
	async mixed => {
		await using dir = await TempDir.create("@pi-mixed-delivery-");
		const id = mixed ? "MixedDelivery" : "MixedDeliveryControl";
		const foreignJob = "OPERATOR_JOB_COMPLETED";
		const report = "DELIVERY_ANSWER_FROM_JOB";
		const job = Promise.withResolvers<string>();
		let driveOwner: object | undefined;
		let deliveryOwner: object | undefined;
		let batched: boolean | undefined;
		const owned = await openOwnedJobSession({
			dir,
			id,
			observe: true,
			operatorPrompt: true,
			// The operator's job lands together with the drive's own, so one turn delivers both. The drive's job
			// registered before any run claimed the session, so the session did not see who started it.
			afterOperator: mixed
				? async () => {
						job.resolve(foreignJob);
					}
				: undefined,
			handler: context => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes("Drive the original job")) driveOwner = owned.session.liveTurnOwner();
				if (mixed && last.includes(OPERATOR_PROMPT)) {
					owned.session.asyncJobManager?.register("bash", "operator work", () => job.promise, {
						id: `${id}OperatorJob`,
						ownerId: id,
					});
				}
				if (last.includes(JOB_RESULT)) {
					batched = last.includes(foreignJob);
					deliveryOwner = owned.session.liveTurnOwner();
					return { content: [report] };
				}
				return silentTurn;
			},
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Drive the original job",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(batched).toBe(mixed);
			expect(deliveryOwner).toBe(driveOwner);
			expect(result.output).toContain(report);
		} finally {
			job.resolve(foreignJob);
			await owned.close();
		}
	},
	30_000,
);

it.each([false, true])(
	"a delivery that carries the job the drive's own turn started stays with the drive (operator's job in the batch: %s)",
	async mixed => {
		await using dir = await TempDir.create("@pi-mixed-own-delivery-");
		const id = mixed ? "MixedOwnDelivery" : "MixedOwnDeliveryControl";
		const foreignJob = "OPERATOR_JOB_COMPLETED";
		const report = "DELIVERY_ANSWER_FROM_JOB";
		const driveJob = Promise.withResolvers<string>();
		const operatorJob = Promise.withResolvers<string>();
		let driveOwner: object | undefined;
		let deliveryOwner: object | undefined;
		let batched: boolean | undefined;
		const owned = await openOwnedJobSession({
			dir,
			id,
			job: false,
			observe: true,
			operatorPrompt: true,
			// The operator's job lands first and the drive's right after it, so one turn delivers both.
			afterOperator: async () => {
				if (mixed) operatorJob.resolve(foreignJob);
				driveJob.resolve(JOB_RESULT);
			},
			handler: context => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes("Drive the original job") && driveOwner === undefined) {
					driveOwner = owned.session.liveTurnOwner();
					owned.session.asyncJobManager?.register("bash", "drive work", () => driveJob.promise, {
						id: `${id}DriveJob`,
						ownerId: id,
					});
				}
				if (mixed && last.includes(OPERATOR_PROMPT)) {
					owned.session.asyncJobManager?.register("bash", "operator work", () => operatorJob.promise, {
						id: `${id}OperatorJob`,
						ownerId: id,
					});
				}
				if (last.includes(JOB_RESULT)) {
					batched = last.includes(foreignJob);
					deliveryOwner = owned.session.liveTurnOwner();
					return { content: [report] };
				}
				return silentTurn;
			},
		});
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: definition,
				message: "Drive the original job",
				structured: false,
				storeMaskCwd: dir.path(),
			});

			expect(driveOwner).toBeDefined();
			expect(batched).toBe(mixed);
			expect(deliveryOwner).toBe(driveOwner);
			expect(result.output).toContain(report);
		} finally {
			driveJob.resolve(JOB_RESULT);
			operatorJob.resolve(foreignJob);
			await owned.close();
		}
	},
	30_000,
);
