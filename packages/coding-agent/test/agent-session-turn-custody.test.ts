import { expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, TurnAdmissionAttempt } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { checkpointTurnWake, TurnAdmissionQueue } from "@oh-my-pi/pi-coding-agent/session/turn-admission";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const OWNER = "Main";
const JOB_RESULT = "Output of the job that waited for admission";

async function start(
	setup: (pi: ExtensionAPI) => void,
	store = SessionManager.inMemory(),
	mockOptions: MockModelOptions = { handler: () => ({ content: ["Done"] }) },
	attach = true,
) {
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"compaction.keepRecentTokens": 1,
		"retry.enabled": true,
		"retry.baseDelayMs": 5,
		"retry.modelFallback": false,
	});
	const registry = new ModelRegistry(auth, undefined, { settings });
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const mock = createMockModel({ ...mockOptions, id: model.id, provider: model.provider });
	const jobs = new AsyncJobManager({});
	const runtime = new ExtensionRuntime();
	const cwd = store.getCwd();
	const extension = await loadExtensionFromFactory(setup, cwd, new EventBus(), runtime, "turn-custody-test");
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				messages: store.buildSessionContext().messages,
			},
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: mock.stream,
		}),
		agentId: OWNER,
		sessionManager: store,
		settings,
		modelRegistry: registry,
		asyncJobManager: jobs,
		extensionRunner: new ExtensionRunner([extension], runtime, cwd, store, registry),
	});
	if (attach) session.startRestoredTurnWakes();
	return {
		session,
		mock,
		jobs,
		async close() {
			await session.dispose();
			await jobs.dispose();
			auth.close();
		},
	};
}

it("does not start a prompt whose granted admission is withdrawn during setup", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session, mock, close } = await start(pi => {
		pi.registerTurnAdmission(() => undefined);
		pi.on("before_agent_start", async () => {
			entered.resolve();
			await release.promise;
		});
	});
	const prompting = session.prompt("This prompt must not reach the model");
	try {
		await withTimeout(entered.promise, 2_000, "Prompt did not reach before_agent_start after admission");
		session.stopTurnAdmission();
		release.resolve();
		await prompting;
		expect(mock.calls).toHaveLength(0);
	} finally {
		release.resolve();
		await Promise.allSettled([prompting]);
		await close();
	}
});

it.each(["prompt", "automatic-retry"] as const)("emits a nonterminal end before the next %s permit", async source => {
	const waiting = Promise.withResolvers<TurnAdmissionAttempt>();
	const permit = Promise.withResolvers<void>();
	const events: string[] = [];
	let attempts = 0;
	let stops = 0;
	const { session, mock, close } = await start(
		pi => {
			pi.registerTurnAdmission(attempt => {
				if (++attempts === 1) return;
				events.push("permit");
				waiting.resolve(attempt);
				return permit.promise;
			});
			if (source === "prompt") {
				pi.on("session_stop", () => {
					if (++stops === 1) return { continue: true, additionalContext: "Continue the established task" };
				});
			}
		},
		undefined,
		source === "automatic-retry"
			? { responses: [{ stopReason: "error", errorMessage: "503 Service Unavailable" }, { content: ["Recovered"] }] }
			: undefined,
	);
	const starts: Array<string | undefined> = [];
	const end = Promise.withResolvers<boolean | undefined>();
	const terminal = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "agent_start") {
			starts.push(event.admissionAttemptId);
			events.push("start");
		}
		if (event.type === "agent_end") {
			events.push("end");
			end.resolve(event.isTerminal);
			if (event.isTerminal) terminal.resolve();
		}
	});
	const prompting = session.prompt("Finish in two runs");
	try {
		const attempt = await withTimeout(waiting.promise, 2_000, "Continuation did not request admission");
		expect(attempt.source).toBe(source);
		expect(await withTimeout(end.promise, 2_000, "Prior end is blocked behind the next permit")).toBe(false);
		expect(events).toEqual(["start", "end", "permit"]);
		expect(session.isStreaming).toBe(false);
		expect(mock.calls).toHaveLength(1);
		permit.resolve();
		await withTimeout(terminal.promise, 2_000, "Continuation did not finish");
		expect(events).toEqual(["start", "end", "permit", "start", "end"]);
		expect(mock.calls).toHaveLength(2);
		expect(starts[1]).toBe(attempt.id);
	} finally {
		permit.resolve();
		await session.abort();
		await Promise.allSettled([prompting]);
		await close();
	}
});

it.each([false, true])("settles a stopped RPC prompt with a preexisting hidden wake: %s", async queued => {
	let stops = 0;
	let calls = 0;
	const h = await start(
		pi => {
			pi.registerTurnAdmission(() => undefined);
			pi.on("session_stop", () =>
				++stops === 1 ? { continue: true, additionalContext: "Continue this prompt" } : undefined,
			);
		},
		undefined,
		{
			handler: async () => {
				if (++calls === 1 && queued) {
					await h.session.sendCustomMessage(
						{ customType: "independent-note", content: "New context", display: false },
						{ deliverAs: "nextTurn", triggerTurn: true },
					);
				}
				return { content: ["Done"] };
			},
		},
	);
	const frame = Promise.withResolvers<RpcPromptResultFrame>();
	const results = new RpcPromptResults(h.session, frame.resolve);
	const ticket = results.begin("stopped-rpc");
	h.session.subscribe(event => results.observe(event));
	try {
		await h.session.prompt("Complete the request", {
			rpcRequestId: ticket.id,
			onAdmissionAttempt: id => results.bindAdmissionAttempt(ticket, id),
			onPromptAdmitted: () => results.markAdmitted(ticket),
		});
		results.settle(ticket);
		await h.session.waitForIdle();
		expect(calls).toBe(2);
		expect(await withTimeout(frame.promise, 2_000, "The continued prompt lost its result")).toMatchObject({
			id: "stopped-rpc",
			status: "completed",
		});
	} finally {
		await h.close();
	}
});

it.each(["first continues", "both continue", "both refused"])("settles both RPC roots: %s", async scenario => {
	const parked = Promise.withResolvers<void>();
	const allow = Promise.withResolvers<void>();
	let stops = 0;
	const h = await start(pi => {
		pi.registerTurnAdmission(
			attempt => {
				if (attempt.rpcRequestId !== undefined) return;
				parked.resolve();
				return allow.promise;
			},
			{ tryReserved: attempt => attempt.rpcRequestId === "reserved-B" },
		);
		pi.on("session_stop", () => {
			stops++;
			if (stops === 1) return { continue: true, additionalContext: "Continue A" };
			if (stops === 2 && scenario !== "first continues") return { continue: true, additionalContext: "Continue B" };
		});
	});
	const frames: RpcPromptResultFrame[] = [];
	const complete = Promise.withResolvers<void>();
	const results = new RpcPromptResults(h.session, frame => {
		frames.push(frame);
		if (frames.length === 2) complete.resolve();
	});
	h.session.subscribe(event => results.observe(event));
	const send = async (id: string) => {
		const ticket = results.begin(id);
		await h.session.prompt(id, {
			rpcRequestId: id,
			onAdmissionAttempt: attempt => results.bindAdmissionAttempt(ticket, attempt),
			onPromptAdmitted: () => results.markAdmitted(ticket),
		});
		results.settle(ticket);
	};
	try {
		await send("rpc-A");
		await withTimeout(parked.promise, 2_000, "A's continuation did not park");
		await send("reserved-B");
		expect(h.mock.calls).toHaveLength(2);
		const refused = scenario === "both refused";
		if (refused) allow.reject(new Error("Continuation permit refused"));
		else allow.resolve();
		await h.session.waitForIdle();
		expect(h.mock.calls).toHaveLength(refused ? 2 : 3);
		await withTimeout(complete.promise, 2_000, "A merged continuation did not settle both RPC tickets");
		const status = refused ? "aborted" : "completed";
		expect(frames.map(frame => `${frame.id}:${frame.status}`).sort()).toEqual([
			`reserved-B:${status}`,
			`rpc-A:${status}`,
		]);
	} finally {
		allow.resolve();
		await h.close();
	}
});

it.each([false, true])(
	"settles both RPC tickets when a reserved prompt overtakes an automatic retry: %s",
	async bFails => {
		const parked = Promise.withResolvers<void>();
		const allow = Promise.withResolvers<void>();
		let calls = 0;
		const failure = { stopReason: "error", errorMessage: "503 Service Unavailable" } as const;
		const h = await start(
			pi =>
				pi.registerTurnAdmission(
					attempt => {
						if (attempt.rpcRequestId !== undefined) return;
						parked.resolve();
						return allow.promise;
					},
					{ tryReserved: attempt => attempt.rpcRequestId === "rpc-B" },
				),
			undefined,
			{
				handler: () => {
					if (++calls === 1) return failure;
					if (calls === 2) {
						allow.resolve();
						if (bFails) return failure;
					}
					return { content: ["Done"] };
				},
			},
		);
		const complete = Promise.withResolvers<void>();
		const outcomes: Record<string, string> = {};
		const results = new RpcPromptResults(h.session, frame => {
			if (frame.id !== undefined) outcomes[frame.id] = frame.status;
			if (Object.keys(outcomes).length === 2) complete.resolve();
		});
		h.session.subscribe(event => results.observe(event));
		const send = async (id: string) => {
			const ticket = results.begin(id);
			await h.session.prompt(id, {
				rpcRequestId: id,
				onAdmissionAttempt: attempt => results.bindAdmissionAttempt(ticket, attempt),
				onPromptAdmitted: () => results.markAdmitted(ticket),
			});
			results.settle(ticket);
		};
		try {
			await send("rpc-A");
			await withTimeout(parked.promise, 2_000, "A's automatic retry did not park");
			await send("rpc-B");
			await withTimeout(h.session.waitForIdle(), 2_000, "The automatic retries did not settle");
			await withTimeout(complete.promise, 2_000, "A coalesced retry lost its RPC ticket");
			expect(outcomes).toEqual(
				bFails ? { "rpc-A": "completed", "rpc-B": "aborted" } : { "rpc-A": "aborted", "rpc-B": "completed" },
			);
		} finally {
			allow.resolve();
			await h.close();
		}
	},
);

it.each(["remove", "restore"])("only the withdrawn RPC steer is aborted while its drain waits: %s", async action => {
	const parked = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = await start(pi =>
		pi.registerTurnAdmission(attempt => {
			if (attempt.source !== "queued-message-drain") return;
			parked.resolve();
			return release.promise;
		}),
	);
	const frames: RpcPromptResultFrame[] = [];
	const first = Promise.withResolvers<void>();
	const both = Promise.withResolvers<void>();
	const results = new RpcPromptResults(h.session, frame => {
		frames.push(frame);
		if (frames.length === 1) first.resolve();
		if (frames.length === 2) both.resolve();
	});
	const session = h.session;
	session.setQueuedPromptWithdrawn(input => results.withdrawQueuedPrompt(input));
	session.subscribe(event => results.observe(event));
	try {
		await session.prompt("First model run");
		// Enter the real queue in the idle state that a late joined prompt reaches.
		const ticket = results.begin("withdrawn-steer");
		await session.steer("Take back this input", undefined, {
			onPromptQueued: input => results.markQueued(ticket, input),
		});
		results.settle(ticket);
		await withTimeout(parked.promise, 2_000, "The steering drain did not park");
		if (action === "remove") {
			expect(session.takeQueuedMessage("Take back this input", "steering")?.text).toBe("Take back this input");
		} else {
			expect(session.clearQueue({ forInterrupt: true }).steering.map(input => input.text)).toEqual([
				"Take back this input",
			]);
			await session.abort();
		}
		await withTimeout(first.promise, 2_000, "The removed input left an open RPC ticket");
		expect(frames).toMatchObject([{ id: "withdrawn-steer", status: "aborted" }]);
		expect(h.mock.calls).toHaveLength(1);
		release.resolve();

		const next = results.begin("unrelated");
		await session.prompt("Separate prompt", {
			rpcRequestId: "unrelated",
			onAdmissionAttempt: attempt => results.bindAdmissionAttempt(next, attempt),
			onPromptAdmitted: () => results.markAdmitted(next),
		});
		results.settle(next);
		await withTimeout(both.promise, 2_000, "The separate prompt did not get its own result");
		expect(frames).toMatchObject([
			{ id: "withdrawn-steer", status: "aborted" },
			{ id: "unrelated", status: "completed" },
		]);
	} finally {
		release.resolve();
		await h.close();
	}
});

it("holds a reopened wake until the host attaches even with an immediate permit", async () => {
	await using dir = await TempDir.create("@omp-reopen-admission-");
	const store = SessionManager.create(dir.path(), dir.path());
	const file = store.getSessionFile()!;
	await checkpointTurnWake(store, [
		{
			role: "custom",
			customType: "test-job-result",
			content: JOB_RESULT,
			display: true,
			timestamp: 1,
		},
	]);
	await store.close();
	const requested = Promise.withResolvers<TurnAdmissionAttempt>();
	const h = await start(
		pi =>
			pi.registerTurnAdmission(attempt => {
				requested.resolve(attempt);
			}),
		await SessionManager.open(file),
		undefined,
		false,
	);
	try {
		const tick = Promise.withResolvers<"no admission">();
		setImmediate(() => tick.resolve("no admission"));
		expect(await Promise.race([requested.promise.then(() => "admission requested"), tick.promise])).toBe(
			"no admission",
		);
		expect(h.mock.calls).toHaveLength(0);
		const started = Promise.withResolvers<string | undefined>();
		h.session.subscribe(event => {
			if (event.type === "agent_start") started.resolve(event.admissionAttemptId);
		});
		h.session.startRestoredTurnWakes();
		const attempt = await withTimeout(requested.promise, 2_000, "Host attach did not request admission");
		expect(await withTimeout(started.promise, 2_000, "The host missed the restored start")).toBe(attempt.id);
		await h.session.waitForIdle();
		expect(h.mock.calls).toHaveLength(1);
		expect(JSON.stringify(h.mock.calls[0]?.context.messages).split(JOB_RESULT)).toHaveLength(2);
	} finally {
		await h.close();
	}
});

it("leaves a shutdown wake unconsumed for the next host", async () => {
	await using dir = await TempDir.create("@omp-clean-shutdown-wake-");
	const store = SessionManager.create(dir.path(), dir.path());
	const path = store.getSessionFile()!;
	const entered = Promise.withResolvers<void>();
	const withheld = Promise.withResolvers<void>();
	const h = await start(
		pi =>
			pi.registerTurnAdmission(attempt => {
				if (attempt.source !== "background") return;
				entered.resolve();
				return withheld.promise;
			}),
		store,
	);
	try {
		const id = h.jobs.register("bash", "Build", async () => JOB_RESULT, { id: "build", ownerId: OWNER });
		await withTimeout(entered.promise, 2_000, "Job did not reach the gate");
		await h.jobs.drainDeliveries({ filter: { ownerId: OWNER } });
		expect(h.jobs.isJobResultConsumed(id)).toBe(true);
		h.session.stopTurnAdmission();
		await h.session.waitForIdle();
		expect(h.mock.calls).toHaveLength(0);
		expect(JSON.stringify(store.buildSessionContext().messages)).not.toContain(JOB_RESULT);
	} finally {
		withheld.resolve();
		await h.close();
	}
	const reopened = await start(pi => pi.registerTurnAdmission(() => undefined), await SessionManager.open(path));
	try {
		await reopened.session.waitForIdle();
		expect(reopened.mock.calls).toHaveLength(1);
		expect(JSON.stringify(reopened.mock.calls[0]?.context.messages).split(JOB_RESULT)).toHaveLength(2);
	} finally {
		await reopened.close();
	}
});

it("delivers an aborted checkpoint ahead of a later autonomous wake", async () => {
	const entered = Promise.withResolvers<void>();
	const withheld = Promise.withResolvers<void>();
	let attempts = 0;
	const h = await start(pi =>
		pi.registerTurnAdmission(attempt => {
			if (attempt.source !== "background" || attempts++ !== 0) return;
			entered.resolve();
			return withheld.promise;
		}),
	);
	try {
		h.jobs.register("bash", "Build", async () => JOB_RESULT, { id: "build", ownerId: OWNER });
		await withTimeout(entered.promise, 2_000, "First result did not park");
		await h.jobs.drainDeliveries({ filter: { ownerId: OWNER } });
		await h.session.abort();
		expect(h.mock.calls).toHaveLength(0);
		await h.session.sendCustomMessage(
			{ customType: "test-card", content: "Later autonomous wake", display: true },
			{ triggerTurn: true },
		);
		expect(h.mock.calls).toHaveLength(1);
		const context = JSON.stringify(h.mock.calls[0]?.context.messages);
		expect(context.split(JOB_RESULT)).toHaveLength(2);
		expect(context.indexOf(JOB_RESULT)).toBeLessThan(context.indexOf("Later autonomous wake"));
	} finally {
		withheld.resolve();
		await h.close();
	}
});

it("retains an accepted background batch when its run cannot claim admission", async () => {
	const request = TurnAdmissionQueue.prototype.request;
	const refusal = spyOn(TurnAdmissionQueue.prototype, "request").mockImplementationOnce(function (
		this: TurnAdmissionQueue,
		...args: Parameters<typeof request>
	) {
		return { ...request.apply(this, args), claim: () => false };
	});
	const h = await start(pi => pi.registerTurnAdmission(() => undefined));
	try {
		const job = h.jobs.register("bash", "Build", async () => JOB_RESULT, { id: "build", ownerId: OWNER });
		await h.jobs.drainDeliveries({ filter: { ownerId: OWNER } });
		await h.session.waitForIdle();
		expect(h.jobs.isJobResultConsumed(job)).toBe(true);
		expect(h.mock.calls).toHaveLength(0);
		await h.session.prompt("Read the accepted result");
		expect(JSON.stringify(h.mock.calls[0]?.context.messages)).toContain(JOB_RESULT);
	} finally {
		refusal.mockRestore();
		await h.close();
	}
});

it("keeps the plan reference when a granted prompt cannot claim the run", async () => {
	const request = TurnAdmissionQueue.prototype.request;
	const refusal = spyOn(TurnAdmissionQueue.prototype, "request").mockImplementationOnce(function (
		this: TurnAdmissionQueue,
		...args: Parameters<typeof request>
	) {
		return { ...request.apply(this, args), claim: () => false };
	});
	await using dir = await TempDir.create("@omp-claim-before-plan-");
	const store = SessionManager.create(dir.path(), dir.path());
	const h = await start(pi => pi.registerTurnAdmission(() => undefined), store);
	const plan = "local://approved-plan.md";
	try {
		await Bun.write(
			resolveLocalUrlToPath(plan, {
				getArtifactsDir: () => store.getArtifactsDir(),
				getSessionId: () => store.getSessionId(),
			}),
			"# Approved Plan\n\nPlan for the next admitted run\n",
		);
		h.session.setPlanReferencePath(plan);
		await h.session.prompt("This run has no claim");
		expect(h.mock.calls).toHaveLength(0);
		await h.session.prompt("Use the approved plan");
		expect(JSON.stringify(h.mock.calls[0]?.context.messages)).toContain(plan);
	} finally {
		refusal.mockRestore();
		await h.close();
	}
});

it("does not count held steering as input owed by a reserved run", async () => {
	const local = Promise.withResolvers<void>();
	const withheld = Promise.withResolvers<void>();
	const h = await start(pi =>
		pi.registerTurnAdmission(
			attempt => {
				if (attempt.rpcRequestId === "reserved") return "reserved";
				local.resolve();
				return withheld.promise;
			},
			{ tryReserved: attempt => attempt.rpcRequestId === "reserved" },
		),
	);
	const counts = Promise.withResolvers<{ delivery: number; session: number }>();
	h.session.subscribe(event => {
		if (event.type === "agent_end" && event.yielded) {
			counts.resolve({ delivery: h.session.queuedInputCount, session: h.session.queuedMessageCount });
		}
	});
	try {
		await h.session.steer("Parked steering");
		await withTimeout(local.promise, 2_000, "Steering did not park");
		await h.session.prompt("Reserved run", { rpcRequestId: "reserved" });
		const observed = await withTimeout(counts.promise, 2_000, "Reserved run did not yield");
		expect(observed.delivery).toBe(0);
		expect(observed.session).toBeGreaterThan(0);
	} finally {
		await h.session.abort();
		withheld.resolve();
		await h.close();
	}
});

it("keeps independently parked steering out of a reserved retry", async () => {
	const local = Promise.withResolvers<void>();
	const withheld = Promise.withResolvers<void>();
	const h = await start(
		pi =>
			pi.registerTurnAdmission(
				attempt => {
					if (attempt.source !== "queued-message-drain") return;
					local.resolve();
					return withheld.promise;
				},
				{ tryReserved: attempt => attempt.rpcRequestId === "reserved-retry" },
			),
		undefined,
		{
			responses: [
				{ stopReason: "error", errorMessage: "400 invalid_request_error: initial failure" },
				{ content: ["Retried"] },
			],
		},
	);
	const started = Promise.withResolvers<string | undefined>();
	const ended = Promise.withResolvers<void>();
	const request = Promise.withResolvers<string>();
	try {
		await h.session.prompt("Fail once");
		h.session.subscribe(event => {
			if (event.type === "agent_start") started.resolve(event.admissionAttemptId);
			if (event.type === "agent_end" && event.yielded) ended.resolve();
		});
		await h.session.steer("Independent steering");
		await withTimeout(local.promise, 2_000, "Steering did not park");
		expect(await h.session.retry({ rpcRequestId: "reserved-retry", onAdmissionAttempt: request.resolve })).toBe(true);
		const attempt = await withTimeout(request.promise, 2_000, "Retry did not request admission");
		expect(await withTimeout(started.promise, 2_000, "Reserved retry did not start")).toBe(attempt);
		await withTimeout(ended.promise, 2_000, "Reserved retry did not yield");
		expect(h.mock.calls).toHaveLength(2);
		expect(JSON.stringify(h.mock.calls[1]?.context.messages)).not.toContain("Independent steering");
		expect(h.session.getQueuedMessages().steering).toEqual(["Independent steering"]);
	} finally {
		await h.session.abort();
		withheld.resolve();
		await h.close();
	}
});

it("withdraws a scheduled RPC retry if its admission handler is suspended", async () => {
	const skipped = Promise.withResolvers<void>();
	const h = await start(pi => pi.registerTurnAdmission(() => undefined), undefined, {
		responses: [
			{ stopReason: "error", errorMessage: "400 invalid_request_error: initial failure" },
			{ content: ["A retry must not run"] },
		],
	});
	try {
		await h.session.prompt("Fail once");
		const retry = h.session.retry({
			rpcRequestId: "withdrawn",
			onAdmissionAttempt: () => {
				throw new Error("Suspended handler started a retry");
			},
			onSkip: skipped.resolve,
		});
		h.session.extensionRunner!.setSuspendedExtensions(() => true);
		expect(await retry).toBe(true);
		await withTimeout(skipped.promise, 2_000, "Suspension stranded the RPC retry");
		expect(h.mock.calls).toHaveLength(1);
	} finally {
		await h.close();
	}
});

it("delivers a checkpointed result on the next deliberate prompt after abort without reopening", async () => {
	const waiting = Promise.withResolvers<TurnAdmissionAttempt>();
	const withheld = Promise.withResolvers<void>();
	const { session, mock, jobs, close } = await start(pi => {
		pi.registerTurnAdmission(attempt => {
			if (attempt.source !== "background") return;
			waiting.resolve(attempt);
			return withheld.promise;
		});
	});
	try {
		const job = jobs.register("bash", "Build", async () => JOB_RESULT, { id: "build", ownerId: OWNER });
		const attempt = await withTimeout(waiting.promise, 2_000, "Job did not request admission");
		await jobs.drainDeliveries({ filter: { ownerId: OWNER } });
		expect(jobs.isJobResultConsumed(job)).toBe(true);

		await session.abort();
		expect(attempt.signal.aborted).toBe(true);
		expect(mock.calls).toHaveLength(0);
		await session.prompt("Continue on my next prompt");
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]?.context.messages).split(JOB_RESULT)).toHaveLength(2);
	} finally {
		withheld.resolve();
		await close();
	}
});

it("closes a refused automatic retry before an unrelated prompt runs", async () => {
	const waiting = Promise.withResolvers<void>();
	const permit = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<boolean>();
	const { session, mock, close } = await start(
		pi => {
			pi.registerTurnAdmission(attempt => {
				if (attempt.source !== "automatic-retry") return;
				waiting.resolve();
				return permit.promise;
			});
		},
		undefined,
		{ responses: [{ stopReason: "error", errorMessage: "503 Service Unavailable" }, { content: ["Unrelated"] }] },
	);
	session.subscribe(event => {
		if (event.type === "auto_retry_end") ended.resolve(event.success);
	});
	const prompting = session.prompt("Trigger a failed model request");
	try {
		await withTimeout(waiting.promise, 2_000, "Retry did not request admission");
		permit.reject(new Error("Admission refused"));
		expect(await withTimeout(ended.promise, 2_000, "Refused retry did not close")).toBe(false);
		expect(mock.calls).toHaveLength(1);
		await prompting;
		await session.prompt("Run an unrelated prompt");
		expect(mock.calls).toHaveLength(2);
	} finally {
		permit.resolve();
		await session.abort();
		await Promise.allSettled([prompting]);
		await close();
	}
});

it("reoffers a parked extension wake only after manual compaction replaces history", async () => {
	const first = Promise.withResolvers<TurnAdmissionAttempt>();
	const second = Promise.withResolvers<TurnAdmissionAttempt>();
	const blocked = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const card = "Card waiting across a manual compaction";
	let attempts = 0;
	const { session, mock, close } = await start(pi => {
		pi.registerTurnAdmission(attempt => {
			if (attempt.source === "prompt") return;
			if (++attempts === 1) {
				first.resolve(attempt);
				return blocked.promise;
			}
			second.resolve(attempt);
			return release.promise;
		});
		pi.on("session_before_compact", event => ({
			compaction: {
				summary: "New compacted history",
				shortSummary: undefined,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {},
			},
		}));
	});
	try {
		await session.prompt("First turn");
		await session.prompt("Second turn");
		const sending = session.sendCustomMessage(
			{ customType: "test-card", content: card, display: true },
			{
				triggerTurn: true,
			},
		);
		try {
			const parked = await withTimeout(first.promise, 2_000, "Card did not park");
			await session.compact();
			expect(parked.signal.aborted).toBe(true);
			await withTimeout(second.promise, 2_000, "Compaction lost the parked card wake");
			expect(mock.calls).toHaveLength(2);
			const completed = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "agent_end") completed.resolve();
			});
			release.resolve();
			await withTimeout(completed.promise, 2_000, "Readmitted card did not run");
			const context = JSON.stringify(mock.calls[2]?.context.messages);
			expect(context).toContain("New compacted history");
			expect(context.split(card)).toHaveLength(2);
		} finally {
			blocked.resolve();
			release.resolve();
			await Promise.allSettled([sending]);
		}
	} finally {
		await close();
	}
});

it("holds an admitted extension wake until handoff commits its replacement history", async () => {
	const entered = Promise.withResolvers<void>();
	const permit = Promise.withResolvers<void>();
	const handoffStarted = Promise.withResolvers<void>();
	const finishHandoff = Promise.withResolvers<string>();
	const behindHandoff = Promise.withResolvers<string>();
	const card = "Card waiting across a handoff";
	const { session, mock, close } = await start(pi => {
		pi.registerTurnAdmission(attempt => {
			if (attempt.source !== "extension") return;
			entered.resolve();
			return permit.promise;
		});
	});
	const generate = spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
		handoffStarted.resolve();
		return finishHandoff.promise;
	});
	const wait = SessionMaintenance.prototype.waitForContextReplacement;
	const observed = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(function (
		this: SessionMaintenance,
		includeHandoff?: boolean,
	) {
		const replacement = wait.call(this, includeHandoff);
		if (replacement) behindHandoff.resolve("waiting for history");
		return replacement;
	});
	try {
		await session.prompt("First turn");
		await session.prompt("Second turn");
		const sending = session.sendCustomMessage(
			{ customType: "test-card", content: card, display: true },
			{
				triggerTurn: true,
			},
		);
		await withTimeout(entered.promise, 2_000, "Card did not park");
		const handoff = session.handoff();
		try {
			await withTimeout(handoffStarted.promise, 2_000, "Handoff did not reach summary generation");
			permit.resolve();
			expect(
				await withTimeout(
					Promise.race([behindHandoff.promise, sending.then(() => "card settled before new history")]),
					2_000,
					"Card did not reach the history barrier",
				),
			).toBe("waiting for history");
			expect(mock.calls).toHaveLength(2);
			expect(session.isStreaming).toBe(false);
		} finally {
			finishHandoff.resolve("## Goal\nContinue from handoff");
			permit.resolve();
			await Promise.allSettled([handoff, sending]);
		}
		expect(mock.calls).toHaveLength(3);
		const context = JSON.stringify(mock.calls[2]?.context.messages);
		expect(context).toContain("Continue from handoff");
		expect(context.split(card)).toHaveLength(2);
	} finally {
		finishHandoff.resolve("## Goal\nContinue from handoff");
		permit.resolve();
		observed.mockRestore();
		generate.mockRestore();
		await close();
	}
});

it("does not add a handoff wait to an extension wake with no admission handler", async () => {
	const handoffStarted = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<string>();
	const card = "Ungated extension wake";
	const { session, mock, close } = await start(() => {});
	const generate = spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
		handoffStarted.resolve();
		return finish.promise;
	});
	try {
		await session.prompt("First turn");
		await session.prompt("Second turn");
		const handoff = session.handoff();
		await withTimeout(handoffStarted.promise, 2_000, "Handoff did not start");
		const sending = session.sendCustomMessage(
			{ customType: "test-card", content: card, display: true },
			{ triggerTurn: true },
		);
		try {
			await withTimeout(sending, 2_000, "An ungated wake waited for the handoff");
			expect(mock.calls).toHaveLength(3);
			expect(JSON.stringify(mock.calls[2]?.context.messages)).toContain(card);
		} finally {
			finish.resolve("## Goal\nContinue from handoff");
			await Promise.allSettled([handoff, sending]);
		}
	} finally {
		finish.resolve("## Goal\nContinue from handoff");
		generate.mockRestore();
		await close();
	}
});

it("keeps one parked job input in its original transcript through abort, switch and compaction", async () => {
	await using dir = await TempDir.create("@omp-turn-custody-");
	const store = SessionManager.create(dir.path(), dir.path());
	const originalFile = store.getSessionFile()!;
	const other = SessionManager.create(dir.path(), dir.path());
	const otherFile = other.getSessionFile()!;
	await other.ensureOnDisk();
	await other.close();
	const attempts = [
		Promise.withResolvers<TurnAdmissionAttempt>(),
		Promise.withResolvers<TurnAdmissionAttempt>(),
		Promise.withResolvers<TurnAdmissionAttempt>(),
	];
	const blocked = Promise.withResolvers<void>();
	const permit = Promise.withResolvers<void>();
	let jobAttempts = 0;
	const { session, mock, jobs, close } = await start(pi => {
		pi.registerTurnAdmission(attempt => {
			if (attempt.source !== "background") return;
			const index = jobAttempts++;
			attempts[index]?.resolve(attempt);
			return index < 2 ? blocked.promise : permit.promise;
		});
		pi.on("session_before_compact", event => ({
			compaction: {
				summary: "History after compaction",
				shortSummary: undefined,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {},
			},
		}));
	}, store);
	try {
		await session.prompt("First turn");
		await session.prompt("Second turn");
		const job = jobs.register("bash", "Build", async () => JOB_RESULT, { id: "build", ownerId: OWNER });
		const [first, reopened, compacted] = attempts;
		const beforeSwitch = await withTimeout(first!.promise, 2_000, "Job did not park before the switch");
		await jobs.drainDeliveries({ filter: { ownerId: OWNER } });
		expect(jobs.isJobResultConsumed(job)).toBe(true);
		expect(JSON.stringify(store.buildSessionContext().messages)).not.toContain(JOB_RESULT);
		expect(await session.switchSession(otherFile)).toBe(true);
		expect(beforeSwitch.signal.aborted).toBe(true);
		expect(JSON.stringify(store.getEntries())).not.toContain(JOB_RESULT);
		expect(await session.switchSession(originalFile)).toBe(true);
		const beforeCompaction = await withTimeout(
			reopened!.promise,
			2_000,
			"Original transcript did not reoffer the job",
		);
		await session.compact();
		expect(beforeCompaction.signal.aborted).toBe(true);
		await withTimeout(compacted!.promise, 2_000, "Compaction did not reoffer the job");
		expect(JSON.stringify(store.buildSessionContext().messages)).not.toContain(JOB_RESULT);
		expect(mock.calls).toHaveLength(2);
		const saved = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "agent_end") saved.resolve();
		});
		permit.resolve();
		await withTimeout(saved.promise, 2_000, "Restored job did not finish");
		await session.waitForIdle();
		const context = JSON.stringify(mock.calls[2]?.context.messages);
		expect(context).toContain("History after compaction");
		expect(context.split(JOB_RESULT)).toHaveLength(2);
		expect(await session.switchSession(originalFile)).toBe(true);
		expect(jobAttempts).toBe(3);
		expect(
			store.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "async-result"),
		).toHaveLength(1);
	} finally {
		blocked.resolve();
		permit.resolve();
		await close();
	}
});
