import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CostCapError, type CostCapRefusal, type CostGateApi } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { toError } from "@oh-my-pi/pi-utils";
import { HeldFileSessionStorage } from "./file-write-hold";
import { ProbeEvidence } from "./evidence";
import { startupCompletion, type StartupProbeConfig } from "./inventory";
import { createProbeStorage } from "./storage";
import note from "./note.md" with { type: "text" };
import seedInput from "./seed.md" with { type: "text" };
import system from "./system.md" with { type: "text" };
import { registerProbeCommands, resetProbeSessionContext } from "./probe-commands";
import { watchStartupRelease } from "./write-control";

const scenario = Bun.argv[2] ?? "startup";
const marker = "rpc-startup-note";

/** Lose one acknowledgement after a REAL append; authoritative repair must retain its entry id. */
class RpcStartupStorage extends HeldFileSessionStorage {
	#lostAcknowledgement = false;

	override openWriter(
		file: string,
		options?: { flags?: "a" | "w"; onError?: (error: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(file, options);
		let failure: Error | undefined;
		return {
			...writer,
			append: async line => {
				await writer.append(line);
				if (scenario.includes("recover") && line.includes(marker) && !this.#lostAcknowledgement) {
					this.#lostAcknowledgement = true;
					failure = new Error("Startup append committed but its acknowledgement was lost");
					options?.onError?.(failure);
					throw failure;
				}
			},
			flush: async () => {
				await writer.flush();
				if (failure) throw failure;
			},
			getError: () => failure ?? writer.getError(),
		};
	}
}

const cwd = process.cwd();
const config = Bun.argv[3] ? ((await Bun.file(Bun.argv[3]).json()) as StartupProbeConfig) : undefined;
await using evidence = config ? new ProbeEvidence(config) : undefined;
const observers: Promise<void>[] = [];
const observerErrors: unknown[] = [];
const record = evidence?.record ?? (() => {});
const store = config ? await createProbeStorage(config, record, marker) : undefined;
const storage = store?.storage ?? new RpcStartupStorage(marker, 600_000, () => {});
if (!store) await (storage as HeldFileSessionStorage).initialize();
const control = store?.control ?? (storage as HeldFileSessionStorage).control;
if (evidence) evidence.store = store;
let heldAt: number | undefined;
// Storage-fault control stays available after stdin EOF or extension shutdown.
// Cancellation itself is still driven by real channel frames/lifecycle events.
const { releaseWrite, releaseWatcher } = watchStartupRelease(cwd, control, config?.holdMs ?? 0, () => heldAt);
const sessionDir = path.join(cwd, "sessions");
const seed = SessionManager.create(cwd, sessionDir, storage);
seed.appendMessage({ role: "user", content: seedInput, timestamp: Date.now() });
await seed.ensureOnDisk();
await seed.flush();
const originalFile = seed.getSessionFile();
if (!originalFile) throw new Error("Persistent RPC fixture has no backing file");
await seed.close();
const sessionManager = await SessionManager.open(originalFile, sessionDir, storage, { initialCwd: cwd });
if (evidence) {
	evidence.targetFile = originalFile;
	evidence.instrumentRecovery(sessionManager);
	await evidence.recordNow("resumed", { sessionId: sessionManager.getSessionId(), sessionFile: originalFile });
}
if (scenario === "startup-switch") {
	const successor = SessionManager.create(cwd, path.join(cwd, "successor"), storage);
	successor.appendMessage({ role: "user", content: seedInput, timestamp: Date.now() });
	await successor.ensureOnDisk();
	await successor.flush();
	await Bun.write(path.join(cwd, "successor.json"), JSON.stringify({ sessionFile: successor.getSessionFile() }));
	await successor.close();
}
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "startup-probe-not-a-secret");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"), {
	cacheDbPath: path.join(cwd, "models.db"),
});
const refusal: CostCapRefusal = { spent: 2, cap: 1, message: "RPC probe cost cap" };
let nextRefusal: CostCapRefusal | undefined;
const costGate: CostGateApi = {
	capped: true,
	spent: 0,
	onCapChange: () => () => {},
	check: () => {
		const result = nextRefusal;
		nextRefusal = undefined;
		return result;
	},
	admit: () => {
		if (nextRefusal) throw new CostCapError(nextRefusal);
	},
	record() {},
	meter: stream => stream,
};
let installed = false;
let veto = false;
const firstModelStarted = Promise.withResolvers<void>();
let finishModel: (() => void) | undefined;
const releaseInput = Promise.withResolvers<void>();
const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		const install = async (ctx: ExtensionContext) => {
			installed = true;
			record("barrier_installed");
			control.arm();
			if ("arm" in storage && typeof storage.arm === "function") storage.arm();
			const receipt = await pi.sendStartupMessage({
				customType: marker,
				content: note,
				display: true,
				details: { marker },
			});
			evidence?.observe(receipt);
			record("note_retained", {
				entryId: receipt.entryId,
				entry: sessionManager.getEntries().find(entry => entry.id === receipt.entryId),
			});
			ctx.ui.notify(`receipt:${receipt.entryId}`);
			const observed = receipt.written.then(
				written => {
					fs.writeFileSync(path.join(cwd, "receipt.json"), JSON.stringify(written));
					ctx.ui.notify("startup written");
				},
				() => ctx.ui.notify("startup cancelled"),
			);
			if (evidence) evidence.track(observed);
			else
				observers.push(
					observed.catch(error => {
						observerErrors.push(error);
					}),
				);
			await control.started.promise;
			heldAt = performance.now();
			record("checkpoint", { label: "startup_held" });
			ctx.ui.notify("startup held");
		};
		const controls = async (ctx: ExtensionContext) => {
			for (;;) {
				const action = await ctx.ui.select("startup RPC control", [
					"release",
					"release-input",
					"finish-model",
					"reset-context",
					"irc",
					"yield",
					"cap",
					"veto",
					"shutdown",
				]);
				if (!action) return;
				switch (action) {
					case "release":
						await releaseWrite();
						break;
					case "release-input":
						releaseInput.resolve();
						break;
					case "finish-model":
						finishModel?.();
						break;
					case "reset-context":
						void resetProbeSessionContext(session, ctx).catch(error =>
							session.emitNotice("error", toError(error).message, "fixture-control"),
						);
						break;
					case "irc":
						void session.deliverIrcMessage({
							id: Bun.randomUUIDv7(),
							from: "ProbePeer",
							to: "Main",
							body: "autonomous long turn",
							ts: Date.now(),
						});
						break;
					case "yield":
						void session
							.queueLaunchCompletion(startupCompletion(session.sessionId, "autonomous notice"))
							.catch(error => session.emitNotice("error", toError(error).message, "fixture-control"));
						break;
					case "cap":
						nextRefusal = refusal;
						break;
					case "veto":
						veto = true;
						break;
					case "shutdown":
						ctx.shutdown();
						return;
				}
				ctx.ui.notify(`control:${action}`);
			}
		};
		pi.on("session_start", async (_event, ctx) => {
			void controls(ctx).catch(error => session.emitNotice("error", toError(error).message, "fixture-control"));
			if (!scenario.startsWith("late") && !scenario.startsWith("no-barrier")) await install(ctx);
		});
		pi.on("session_before_switch", async () => (veto ? { cancel: true } : undefined));
		pi.on("input", async (event, ctx) => {
			if (scenario.includes("hook") && event.text.includes("replacement")) {
				ctx.ui.notify("input held");
				await releaseInput.promise;
			}
			if (scenario.startsWith("late") && !installed) {
				if (event.text.includes("autonomous before barrier")) {
					void session.deliverIrcMessage({
						id: Bun.randomUUIDv7(),
						from: "ProbePeer",
						to: "Main",
						body: "autonomous completed turn",
						ts: Date.now(),
					});
					await firstModelStarted.promise;
					await session.waitForIdle();
				}
				if (event.text.includes("cap before barrier")) {
					nextRefusal = refusal;
					await session.sendCustomMessage(
						{ customType: "cap-contender", content: note, display: false },
						{ triggerTurn: true },
					);
				}
				await install(ctx);
			}
			ctx.ui.notify(`input:${event.text}`);
		});
		registerProbeCommands(pi);
	},
	cwd,
	new EventBus(),
	runtime,
	"startup-rpc-ticket-probe",
);
const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
let calls = 0;
const mock = createMockModel({
	handler: async (context, options) => {
		const content = context.messages.findLast(
			message => message.role === "user" || message.role === "developer",
		)?.content;
		const text =
			typeof content === "string"
				? content
				: (content?.map(part => (part.type === "text" ? part.text : "")).join("") ?? "");
		await evidence?.recordNow("model_request", {
			purpose: "primary",
			context,
			text,
			barrierInstalled: installed,
			sessionId: session.sessionId,
		});
		session.emitNotice("info", JSON.stringify({ call: ++calls, text }), "startup-rpc-model");
		firstModelStarted.resolve();
		if (text.includes("long turn")) {
			const release = Promise.withResolvers<void>();
			finishModel = release.resolve;
			const onAbort = () => release.resolve();
			options?.signal?.addEventListener("abort", onAbort, { once: true });
			if (options?.signal?.aborted) release.resolve();
			try {
				await release.promise;
			} finally {
				options?.signal?.removeEventListener("abort", onAbort);
				if (finishModel === release.resolve) finishModel = undefined;
			}
		}
		if (options?.signal?.aborted) return { content: [], stopReason: "aborted" };
		if (text.includes("owned failure")) return { throw: "400 invalid_request_error: owned RPC failure" };
		return { content: ["RPC probe completed"] };
	},
});
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected bundled RPC probe model");
const setupModel = createMockModel({
	handler: () => {
		session.emitNotice("info", "setup model request", "startup-rpc-setup");
		record("model_request", { purpose: "setup", barrierInstalled: installed, sessionId: session.sessionId });
		return { content: ["Setup sentinel completed"] };
	},
});
const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
modelRegistry.getApiKey = async (...args) => {
	if (scenario === "no-barrier-hook-setup-error") throw new Error("RPC probe setup failure");
	if (installed) {
		// Real scripted-provider traffic at the existing pre-claim credential
		// seam catches setup leakage even with optional product features off.
		await setupModel
			.stream(model, { systemPrompt: [system], messages: [] }, { apiKey: "startup-probe-not-a-secret" })
			.result();
	}
	return getApiKey(...args);
};
const agent = new Agent({
	getApiKey: () => "startup-probe-not-a-secret",
	initialState: {
		model,
		systemPrompt: [system],
		tools: [],
		messages: sessionManager.buildSessionContext().messages,
	},
	convertToLlm,
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"advisor.enabled": false,
	}),
	modelRegistry,
	extensionRunner,
	costGate,
	skills: [
		{
			name: "startup-probe",
			description: "Startup write probe",
			source: "project",
			filePath: path.join(import.meta.dir, "SKILL.md"),
			baseDir: import.meta.dir,
		},
	],
	skillsSettings: { enableSkillCommands: true },
});
const unsubscribe = session.subscribe(event => {
	if (event.type === "agent_start")
		record("agent_start", { purpose: "primary", sessionId: session.sessionId, barrierInstalled: installed });
	else if (event.type === "agent_end") record("session_event", { frame: event });
});
const heartbeat = config
	? setInterval(() => {
			evidence?.sample();
			record("heartbeat", { holding: control.holding, barrierOpen: session.isStartupMessageBarrierOpen });
		}, 250)
	: undefined;
if (evidence) {
	const dispose = session.dispose.bind(session);
	let disposing: Promise<void> | undefined;
	session.dispose = () =>
		(disposing ??= (async () => {
			try {
				await evidence.dispose(dispose);
			} finally {
				clearInterval(heartbeat);
				releaseWatcher.close();
				unsubscribe();
				try {
					await releaseWrite();
				} finally {
					await evidence.close();
				}
			}
		})());
}
using cleanup = new DisposableStack();
cleanup.defer(() => authStorage.close());
cleanup.defer(unsubscribe);
cleanup.defer(() => releaseWatcher.close());
cleanup.defer(() => clearInterval(heartbeat));
const errors: unknown[] = [];
try {
	await runRpcMode(session);
} catch (error) {
	errors.push(error);
}
try {
	await session.dispose();
} catch (error) {
	errors.push(error);
}
try {
	cleanup.dispose();
} catch (error) {
	errors.push(error);
}
const observed = await Promise.allSettled(observers);
for (const error of observerErrors) {
	if (!errors.includes(error)) errors.push(error);
}
for (const result of observed) {
	if (result.status === "rejected" && !errors.includes(result.reason)) errors.push(result.reason);
}
if (errors.length > 1) throw new AggregateError(errors, "RPC host, receipt observer or cleanup failed");
if (errors.length) throw errors[0];
