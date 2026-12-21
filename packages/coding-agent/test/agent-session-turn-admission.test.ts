import { describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionAPI,
	TurnAdmissionHandler,
	TurnReservationAttempt,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnAdmissionQueue } from "@oh-my-pi/pi-coding-agent/session/turn-admission";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const JOB_RESULT = "Background output for the held turn";
const OWNER = "Main";

interface Harness {
	session: AgentSession;
	mock: MockModel;
	jobs: AsyncJobManager;
	entered: PromiseWithResolvers<AbortSignal>;
	release: PromiseWithResolvers<void>;
	started: PromiseWithResolvers<void>;
	close(): Promise<void>;
}

async function start(sessionManager = SessionManager.inMemory(), gated: boolean | "reserved" = true): Promise<Harness> {
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({ "compaction.enabled": false });
	const registry = new ModelRegistry(auth, undefined, { settings });
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
	const jobs = new AsyncJobManager({});
	const entered = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const runtime = new ExtensionRuntime();
	const cwd = sessionManager.getCwd();
	const extension = await loadExtensionFromFactory(
		api => {
			if (!gated) return;
			const wait: TurnAdmissionHandler = attempt => {
				if (gated === "reserved" && attempt.rpcRequestId === "already-reserved") return "reserved";
				entered.resolve(attempt.signal);
				return release.promise;
			};
			if (gated === "reserved") {
				api.registerTurnAdmission(wait, { tryReserved: attempt => attempt.rpcRequestId === "already-reserved" });
			} else {
				api.registerTurnAdmission(wait);
			}
		},
		cwd,
		new EventBus(),
		runtime,
		"turn-admission-test",
	);
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				systemPrompt: ["Test"],
				messages: sessionManager.buildSessionContext().messages,
			},
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: mock.stream,
		}),
		agentId: OWNER,
		sessionManager,
		settings,
		modelRegistry: registry,
		asyncJobManager: jobs,
		extensionRunner: new ExtensionRunner([extension], runtime, cwd, sessionManager, registry),
	});
	session.subscribe(event => {
		if (event.type === "agent_start") started.resolve();
	});
	return {
		session,
		mock,
		jobs,
		entered,
		release,
		started,
		async close() {
			release.resolve();
			await session.dispose();
			await jobs.dispose();
			auth.close();
		},
	};
}

const jobOptions = { id: "build", ownerId: OWNER };

async function reached(harness: Harness) {
	return Promise.race([
		harness.entered.promise.then(() => "waiting for admission"),
		harness.started.promise.then(() => "run started before admission"),
	]);
}

const CARD = { customType: "external-input", content: "Card sent while idle", display: true };

function contextText(harness: Harness) {
	return JSON.stringify(harness.mock.calls.flatMap(call => call.context.messages));
}

describe("turn admission", () => {
	it.each([
		["user input", "User input", (h: Harness) => h.session.prompt("User input")],
		["queued user input", "Queued user input", (h: Harness) => h.session.steer("Queued user input")],
		["extension input", CARD.content, (h: Harness) => h.session.sendCustomMessage(CARD, { triggerTurn: true })],
		[
			"background result",
			JOB_RESULT,
			async (h: Harness) => {
				h.jobs.register("bash", "Build", async () => JOB_RESULT, jobOptions);
				await h.session.settleAsyncWork();
			},
		],
	] as const)("%s waits outside a run", async (_source, input, submit) => {
		const h = await start();
		const submission = submit(h);
		try {
			expect(await reached(h)).toBe("waiting for admission");
			expect(h.session.isStreaming).toBe(false);
			expect(h.mock.calls).toHaveLength(0);
			h.release.resolve();
			await h.started.promise;
			await submission;
			await h.session.waitForIdle();
			expect(h.mock.calls).toHaveLength(1);
			expect(contextText(h)).toContain(input);
		} finally {
			h.release.resolve();
			await Promise.allSettled([submission]);
			await h.close();
		}
	});

	it.each([
		["does not ask an ordinary RPC for a permit before the local turn finishes", false],
		["lets the FIFO head take over an unanswered reservation lookup", true],
	] as const)("%s", async (_description, lookUpReservation) => {
		const h = await start(SessionManager.inMemory(), false);
		const runner = h.session.extensionRunner!;
		const calls: string[] = [];
		const probeEntered = Promise.withResolvers<TurnReservationAttempt>();
		const probeResult = Promise.withResolvers<boolean>();
		const extension = await loadExtensionFromFactory(
			pi => {
				const wait: TurnAdmissionHandler = attempt => {
					calls.push(attempt.rpcRequestId ?? "local");
					if (attempt.rpcRequestId !== undefined) return;
					h.entered.resolve(attempt.signal);
					return h.release.promise;
				};
				pi.registerTurnAdmission(
					wait,
					lookUpReservation
						? {
								tryReserved: attempt => {
									probeEntered.resolve(attempt);
									return probeResult.promise;
								},
							}
						: undefined,
				);
			},
			h.session.sessionManager.getCwd(),
			new EventBus(),
			new ExtensionRuntime(),
			"fifo-turn-admission-test",
		);
		await runner.addExtensions([extension]);
		const queue = new TurnAdmissionQueue();
		const local = queue.request(runner, "extension");
		await h.entered.promise;
		const rpc = queue.request(runner, "prompt", "ordinary-rpc");
		try {
			const probe = lookUpReservation ? await probeEntered.promise : undefined;
			h.release.resolve();
			expect(await local.ready).toBe(true);
			expect(local.claim()).toBe(true);
			expect(queue.started()).toBe(local.id);
			expect(calls).toEqual(["local"]);
			local.finish();
			expect(await rpc.ready).toBe(true);
			expect(calls).toEqual(["local", "ordinary-rpc"]);
			expect(rpc.reserved).toBe(false);
			if (probe) {
				expect(probe.lookupSignal.aborted).toBe(true);
				expect(probe.signal.aborted).toBe(false);
			}
		} finally {
			probeResult.resolve(false);
			local.finish();
			rpc.finish();
			await h.close();
		}
	});

	it("does not mix a parked card into a pre-admitted RPC prompt", async () => {
		const h = await start(undefined, "reserved");
		const card = h.session.sendCustomMessage(CARD, { triggerTurn: true });
		try {
			expect(await reached(h)).toBe("waiting for admission");
			await h.session.prompt("Reserved prompt", { rpcRequestId: "already-reserved" });
			expect(h.mock.calls).toHaveLength(1);
			expect(contextText(h)).toContain("Reserved prompt");
			expect(contextText(h)).not.toContain(CARD.content);
			h.release.resolve();
			await card;
			expect(h.mock.calls).toHaveLength(2);
			expect(JSON.stringify(h.mock.calls[1]?.context.messages)).toContain(CARD.content);
		} finally {
			h.release.resolve();
			await Promise.allSettled([card]);
			await h.close();
		}
	});

	it("keeps previously parked steering out of a pre-admitted RPC turn", async () => {
		const h = await start(undefined, "reserved");
		const secondEnd = Promise.withResolvers<void>();
		let ends = 0;
		h.session.subscribe(event => {
			if (event.type === "agent_end" && ++ends === 2) secondEnd.resolve();
		});
		try {
			await h.session.steer("Parked steering");
			expect(await reached(h)).toBe("waiting for admission");
			await h.session.prompt("Reserved prompt", { rpcRequestId: "already-reserved" });
			expect(h.mock.calls).toHaveLength(1);
			expect(contextText(h)).toContain("Reserved prompt");
			expect(contextText(h)).not.toContain("Parked steering");
			h.release.resolve();
			await secondEnd.promise;
			expect(h.mock.calls).toHaveLength(2);
			expect(JSON.stringify(h.mock.calls[1]?.context.messages)).toContain("Parked steering");
		} finally {
			h.release.resolve();
			await h.close();
		}
	});

	it("returns steering held outside a reserved run when the editor withdraws it", async () => {
		const h = await start(undefined, "reserved");
		const visible = Promise.withResolvers<readonly string[]>();
		const restored = Promise.withResolvers<string[]>();
		h.session.subscribe(event => {
			if (event.type !== "agent_start") return;
			visible.resolve(h.session.getQueuedMessages().steering);
			restored.resolve(h.session.clearQueue({ forInterrupt: true }).steering.map(message => message.text));
		});
		try {
			await h.session.steer("Remove this parked input");
			expect(await reached(h)).toBe("waiting for admission");
			await h.session.prompt("Reserved prompt", { rpcRequestId: "already-reserved" });
			expect(await visible.promise).toEqual(["Remove this parked input"]);
			expect(await restored.promise).toEqual(["Remove this parked input"]);
			expect(h.session.getQueuedMessages().steering).toEqual([]);
			expect(contextText(h)).not.toContain("Remove this parked input");
		} finally {
			await h.session.abort();
			await h.close();
		}
	});

	it("still consults the next handler when the waiting handler is suspended", async () => {
		const h = await start();
		const runner = h.session.extensionRunner!;
		const next = Promise.withResolvers<void>();
		const second = await loadExtensionFromFactory(
			pi =>
				pi.registerTurnAdmission(() => {
					next.resolve();
					return Promise.resolve();
				}),
			h.session.sessionManager.getCwd(),
			new EventBus(),
			new ExtensionRuntime(),
			"second-turn-admission-test",
		);
		await runner.addExtensions([second]);
		const submission = h.session.prompt("Consult both handlers");
		try {
			expect(await reached(h)).toBe("waiting for admission");
			runner.setSuspendedExtensions(extension => extension !== second);
			h.release.resolve();
			const first = await Promise.race([
				next.promise.then(() => "second handler"),
				h.started.promise.then(() => "model start"),
			]);
			expect(first).toBe("second handler");
			await submission;
		} finally {
			h.release.resolve();
			await Promise.allSettled([submission]);
			await h.close();
		}
	});

	it("cannot install a reservation bypass after factory binding", async () => {
		const h = await start();
		const runner = h.session.extensionRunner!;
		const retained = Promise.withResolvers<ExtensionAPI["registerTurnAdmission"]>();
		const consulted: string[] = [];
		const second = await loadExtensionFromFactory(
			async pi => {
				await Promise.resolve();
				pi.registerTurnAdmission(attempt => {
					consulted.push(attempt.rpcRequestId ?? "local");
				});
				retained.resolve(pi.registerTurnAdmission);
			},
			h.session.sessionManager.getCwd(),
			new EventBus(),
			new ExtensionRuntime(),
			"late-reservation-test",
		);
		await runner.addExtensions([second]);
		const queue = new TurnAdmissionQueue();
		const local = queue.request(runner, "extension");
		await h.entered.promise;
		let rejection: unknown;
		try {
			const register = await retained.promise;
			register(() => undefined, { tryReserved: attempt => attempt.rpcRequestId === "late-rpc" });
		} catch (error) {
			rejection = error;
		}
		const rpc = queue.request(runner, "prompt", "late-rpc");
		try {
			const first = Promise.race([local.ready.then(() => "local"), rpc.ready.then(() => "RPC")]);
			// Let an early lookup and its readiness callbacks run while the local gate is held.
			const nextTick = Promise.withResolvers<void>();
			setImmediate(nextTick.resolve);
			await nextTick.promise;
			h.release.resolve();
			expect(await first).toBe("local");
			expect(rejection).toBeInstanceOf(Error);
			expect(await local.ready).toBe(true);
			local.finish();
			expect(await rpc.ready).toBe(true);
			expect(rpc.reserved).toBe(false);
			expect(consulted).toEqual(["local", "late-rpc"]);
		} finally {
			h.release.resolve();
			local.finish();
			rpc.finish();
			await h.close();
		}
	});

	it("keeps a parked job result across shutdown without starting a run", async () => {
		await using dir = await TempDir.create("omp-turn-admission-");
		const store = SessionManager.create(dir.path(), dir.path());
		const file = store.getSessionFile()!;
		const h = await start(store);
		let resumed: Harness | undefined;
		try {
			const job = h.jobs.register("bash", "Build", async () => JOB_RESULT, jobOptions);
			expect(await reached(h)).toBe("waiting for admission");
			await h.jobs.drainDeliveries({ filter: { ownerId: OWNER } });
			expect(h.jobs.isJobResultConsumed(job)).toBe(true);
			await h.session.dispose();
			expect((await h.entered.promise).aborted).toBe(true);
			expect(h.mock.calls).toHaveLength(0);
			resumed = await start(await SessionManager.open(file), false);
			await resumed.session.prompt("Read saved work");
			expect(contextText(resumed).split(JOB_RESULT)).toHaveLength(2);
		} finally {
			await resumed?.close();
			await h.close();
		}
	});
});
