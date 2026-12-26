import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { claimRpcInput } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-input";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// A real RPC process around a real session. Direct `compact` and `handoff` frames run the session's own pass, which
// waits on the read of the entries before the newest compaction's cut: that read never ends, so the pass ends only
// when it is stopped. Entering the read queues a steer (as input that arrives while a pass runs), then records the read.
// Slash `/compact` and `/handoff` (prompt frames) with FIXTURE_SLASH run until the maintenance record they took is
// cancelled. Every step is appended to `events.jsonl`.
const events = path.join(process.cwd(), "events.jsonl");
const record = (event: Record<string, unknown>): void => {
	fs.appendFileSync(events, `${JSON.stringify(event)}\n`);
};

const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));
const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const sessionManager = SessionManager.inMemory(process.cwd());
sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }], timestamp: Date.now() - 2 });
sessionManager.appendMessage({
	role: "assistant",
	content: [{ type: "text", text: "seed response" }],
	api: model.api,
	provider: model.provider,
	model: model.id,
	stopReason: "stop",
	usage: {
		input: 16,
		output: 8,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 24,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	timestamp: Date.now() - 1,
});
const mock = createMockModel({
	handler: context => {
		const last = context.messages.at(-1);
		record({ model: JSON.stringify(last?.content ?? "") });
		return { content: ["ok"] };
	},
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});

// With FIXTURE_HOLD_STARTUP a `session_start` handler holds startup, with FIXTURE_HOLD_INPUT an `input` handler holds
// each prompt, and with FIXTURE_HOLD_SET_MODEL `set_model` (an ordinary serial frame) holds, until the test writes
// `release` in the working directory; each records that it holds. Without the first two the session has no extension
// runner.
const holdStartup = process.env.FIXTURE_HOLD_STARTUP === "1";
const holdInput = process.env.FIXTURE_HOLD_INPUT === "1";
const holdSetModel = process.env.FIXTURE_HOLD_SET_MODEL === "1";
/** Waits for the test to write `release` (the first hold) or `release<n>` (each later one), so holds can be let go one at a time. */
async function untilReleased(n = 1): Promise<void> {
	const file = path.join(process.cwd(), n === 1 ? "release" : `release${n}`);
	while (!fs.existsSync(file)) await Bun.sleep(10);
}
// The older entries count as loaded until the startup hold ends: the runner reads them before it runs a
// `session_start` handler with no reducer, and that read never ends here, so the hold would never be reached.
let startupOver = !holdStartup;
let extensionRunner: ExtensionRunner | undefined;
if (holdStartup || holdInput) {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		pi => {
			if (holdStartup) {
				pi.on("session_start", async () => {
					record({ startupHeld: true });
					await untilReleased();
					startupOver = true;
					return undefined;
				});
			}
			if (holdInput) {
				pi.on("input", async () => {
					record({ inputHeld: true });
					await untilReleased();
					return undefined;
				});
			}
		},
		process.cwd(),
		new EventBus(),
		runtime,
		"maintenance-hold",
	);
	extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
}

const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
	...(extensionRunner ? { extensionRunner } : {}),
});

// Every compaction entry the session appends, so a test can tell a cancelled pass from one that committed.
const appendCompaction = sessionManager.appendCompaction.bind(sessionManager);
sessionManager.appendCompaction = (...args) => {
	record({ appended: true });
	return appendCompaction(...args);
};
// With FIXTURE_HOLD_APPLY the pass waits on the stored prompt's apply (never settles) instead of the history read.
if (process.env.FIXTURE_HOLD_APPLY) {
	const apply = session.applyPendingPrompt.bind(session);
	session.applyPendingPrompt = label => {
		if (label !== "stored prompt compact" && label !== "stored prompt handoff") return apply(label);
		record({ apply: true });
		return new Promise<void>(() => {});
	};
}
if (holdSetModel) {
	// The session's own model is the one `set_model` finds, whatever the machine's credentials.
	session.getAvailableModels = () => [model];
	const setModel = session.setModel.bind(session);
	let setModels = 0;
	session.setModel = async (...args) => {
		const call = ++setModels;
		record({ setModelHeld: true, call });
		await untilReleased(call);
		const result = await setModel(...args);
		// With FIXTURE_TURN_AFTER_SET_MODEL the held frame then runs an ordinary turn, before the frames behind it:
		// a turn that takes queued input the restore behind it is about to take back would send it to the model.
		if (process.env.FIXTURE_TURN_AFTER_SET_MODEL === "1") {
			record({ turnAfterSetModel: "start" });
			await session.prompt("after the hold");
			record({ turnAfterSetModel: "end" });
		}
		return result;
	};
}
sessionManager.isHistoryLoaded = () => !startupOver;
sessionManager.loadHistory = () => {
	void session.steer("queued while the pass runs").then(() => record({ read: true, queued: true }));
	return new Promise<void>(() => {});
};

const compact = session.compact.bind(session);
session.compact = async (instructions, options) => {
	if (!process.env.FIXTURE_SLASH) {
		record({ sessionCall: "compact" });
		return compact(instructions, options);
	}
	return untilStopped(
		"compact",
		options?.pass?.signal ?? options?.signal,
		reason => new CompactionCancelledError(undefined, { cause: reason }),
	);
};
const handoff = session.handoff.bind(session);
session.handoff = async (instructions, options) => {
	if (!process.env.FIXTURE_SLASH) {
		record({ sessionCall: "handoff" });
		return handoff(instructions, options);
	}
	return untilStopped("handoff", options?.pass?.signal ?? options?.signal, reason => new Error(String(reason)));
};

function untilStopped(
	command: string,
	signal: AbortSignal | undefined,
	fail: (reason: unknown) => Error,
): Promise<never> {
	record({ command, started: true, signal: signal !== undefined });
	const { promise, reject } = Promise.withResolvers<never>();
	signal?.addEventListener(
		"abort",
		() => {
			record({ command, stopped: String(signal.reason) });
			reject(fail(signal.reason));
		},
		{ once: true },
	);
	return promise;
}

// Every queued-delivery hold the session hands out, and EVERY release call on it, whether or not the hold had
// already ended: a test reads how many holds were taken and how many times each was released, so a suppressed
// second call cannot hide behind the hold's own idempotence.
let holds = 0;
const holdQueuedDelivery = agent.holdQueuedDelivery.bind(agent);
agent.holdQueuedDelivery = () => {
	const id = ++holds;
	record({ hold: "taken", id });
	const hold = holdQueuedDelivery();
	const release = hold.release.bind(hold);
	return Object.assign(hold, {
		release: () => {
			record({ hold: "released", id, alreadyEnded: hold.ended });
			release();
		},
	});
};

// With a hold, stdin's end is recorded as the process reads it, so a test releases the hold only once the process
// has seen the client go. With FIXTURE_INPUT_ERROR the stream fails instead of ending, as a broken transport does:
// the frames already read still run, and the read itself rejects out of `runRpcMode`.
const failInput = process.env.FIXTURE_INPUT_ERROR === "1";
const input =
	holdStartup || holdInput || holdSetModel || failInput
		? claimRpcInput().pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					flush: controller => {
						record({ inputEnded: true });
						if (failInput) controller.error(new Error("fixture transport failure"));
					},
				}),
			)
		: undefined;
try {
	await runRpcMode(session, input ? { input } : {});
} catch (error) {
	record({ runRpcModeFailed: String(error), agentHeld: agent.isQueuedDeliveryHeld });
	// With FIXTURE_SETTLE_AFTER_FAILURE the process stays up after the rejection until the test lets the held frame
	// go, so the frames still queued behind it run, and their effect on the agent's holds is recorded.
	if (process.env.FIXTURE_SETTLE_AFTER_FAILURE === "1") {
		await untilReleased();
		for (let turn = 0; turn < 60; turn++) await Bun.sleep(25);
		record({ agentHeldAfterFrames: agent.isQueuedDeliveryHeld });
	}
	await session.dispose();
	record({ agentHeldAfterDispose: agent.isQueuedDeliveryHeld });
	process.exit(7);
}
