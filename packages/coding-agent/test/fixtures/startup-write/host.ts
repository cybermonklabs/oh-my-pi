import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { GEMINI_HEADER_RUNAWAY_THRESHOLD } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/launch-completion";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { StartupMessageReceipt } from "@oh-my-pi/pi-coding-agent/session/startup-message-barrier";
import { initTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { prompt, toError, withTimeout } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import { ProbeEvidence } from "./evidence";
import { startupCompletion, type StartupProbeConfig } from "./inventory";
import { createProbeStorage } from "./storage";
import { createAssistantMessage } from "../../helpers/agent-session-setup";
import headerTemplate from "./header.md" with { type: "text" };
import input from "./input.md" with { type: "text" };
import note from "./note.md" with { type: "text" };
import seedInput from "./seed.md" with { type: "text" };
import setup from "./setup.md" with { type: "text" };
import system from "./system.md" with { type: "text" };
import { observeComposerInput } from "./tui-probe";

/** Feed the callback installed by the real session without starting a provider turn. */
class ProbeAgent extends Agent {
	assistantEvent: ((message: AssistantMessage, event: AssistantMessageEvent) => void) | undefined;

	override setAssistantMessageEventInterceptor(
		callback: ((message: AssistantMessage, event: AssistantMessageEvent) => void) | undefined,
	): void {
		super.setAssistantMessageEventInterceptor(callback);
		this.assistantEvent = callback;
	}
}

const config = (await Bun.file(Bun.argv[2]).json()) as StartupProbeConfig;
await using evidence = new ProbeEvidence(config);
const record = evidence.record;
const firstModel = Promise.withResolvers<void>();
const store = await createProbeStorage(
	config,
	record,
	config.probeId,
	config.interface === "legacy" ? firstModel.promise : undefined,
);
evidence.store = store;
const storage = store.storage;
const control = store.control;
const cwd = config.work;
const sessionDir = path.join(cwd, "sessions");
let sessionManager: SessionManager;
if (config.stimulus === "nonpersistent") {
	sessionManager = SessionManager.inMemory(cwd);
} else if (config.fresh) {
	sessionManager = SessionManager.create(cwd, sessionDir, storage);
} else {
	const seed = SessionManager.create(cwd, sessionDir, storage);
	seed.appendMessage({ role: "user", content: seedInput, timestamp: Date.now() });
	await seed.ensureOnDisk();
	await seed.flush();
	const file = seed.getSessionFile();
	if (!file) throw new Error("Persistent seed did not allocate a session file");
	await seed.close();
	sessionManager = await SessionManager.open(file, sessionDir, storage, { initialCwd: cwd, throwIfMissing: true });
}
const sessionFile = sessionManager.getSessionFile();
evidence.targetFile = sessionFile;
evidence.instrumentRecovery(sessionManager);
await evidence.recordNow(config.fresh ? "fresh" : "resumed", { sessionId: sessionManager.getSessionId(), sessionFile });
if (config.stimulus === "relocate" && typeof storage.claimSession === "function") {
	const originalId = sessionManager.getSessionId();
	const claim = storage.claimSession.bind(storage);
	// The fork has no giveUpSessionClaim. Close the clean resumed writer before
	// installing the note (close may repair a failed writer), then refuse its next claim.
	// Only the product's timer repairs the later faulted startup publication.
	await sessionManager.close();
	storage.claimSession = (id, file) => {
		if (id === originalId) {
			record("ownership_refused", { sessionId: id, file });
			return null;
		}
		return claim(id, file);
	};
	record("ownership_withdrawn", { sessionId: originalId, route: "clean SessionManager.close before startup" });
}
if (config.stimulus.startsWith("move-") || config.stimulus === "project-adopt") {
	evidence.followName = sessionFile ? path.basename(sessionFile) : undefined;
}

/** Snapshot the actual session identity, path, barrier and receipt immediately after a move settles. */
function moveState(): Record<string, unknown> {
	return {
		sessionId: session.sessionId,
		sessionFile: sessionManager.getSessionFile(),
		cwd: sessionManager.getCwd(),
		barrierOpen: session.isStartupMessageBarrierOpen,
	};
}
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "startup-probe-not-a-secret");
authStorage.keys.setRuntime("openrouter", "startup-probe-not-a-secret");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"), {
	cacheDbPath: path.join(cwd, "models.db"),
});
const model =
	config.stimulus === "header-recovery"
		? createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" }).model
		: getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected bundled test model");
let setupArmed = false;
let startupFailure: Error | undefined;
let extensionApi: ExtensionAPI | undefined;
let receipt: StartupMessageReceipt | undefined;
let stopComposerInput = () => {};
const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		extensionApi = pi;
		pi.on("session_start", async (_event, ctx) => {
			try {
				record("session_start");
				if (config.stimulus === "tui") stopComposerInput = observeComposerInput(ctx.ui, input.trim(), record);
				if (config.noBarrier) {
					record("no_barrier");
					setupArmed = true;
					if (config.stimulus === "print-startup") {
						pi.sendMessage(
							{ customType: "startup-extension-turn", content: setup, display: false },
							{ triggerTurn: true },
						);
					}
					return;
				}
				if (config.stimulus === "relocate" && typeof storage.claimSession !== "function") {
					// The driver decides source applicability before launching a host. Reaching
					// this storage without an ownership route is a fixture error, never a pass.
					throw new Error("Automatic S14 relocation was launched on storage without an ownership route");
				}
				control.arm();
				if ("arm" in storage && typeof storage.arm === "function") storage.arm();
				const payload = {
					customType: "startup-write-probe",
					content: note,
					display: true,
					details: { probeId: config.probeId },
				};
				if (config.interface === "legacy") {
					const returned = pi.sendMessage(payload);
					record("legacy_send_returned", { returnedType: typeof returned });
				} else {
					if (typeof pi.sendStartupMessage !== "function") {
						throw new Error(
							"Missing sendStartupMessage capability: modern inventory needs the later host implementation; this is not a legacy ordering violation",
						);
					}
					if (config.stimulus === "nonpersistent") {
						try {
							await pi.sendStartupMessage(payload);
							record("contract_violation", { error: "Nonpersistent startup operation returned a receipt" });
						} catch (error) {
							record("nonpersistent_refusal", {
								error: toError(error).message,
								barrierOpen: session.isStartupMessageBarrierOpen,
								entries: sessionManager.getEntries(),
							});
						}
						return;
					}
					receipt = await pi.sendStartupMessage(payload);
					evidence.observe(receipt);
				}
				await control.started.promise;
				const retained = sessionManager
					.getEntries()
					.filter(entry => entry.type === "custom_message" && entry.customType === "startup-write-probe");
				if (retained.length !== 1) throw new Error(`Expected one retained startup note, got ${retained.length}`);
				record("note_retained", { entryId: retained[0].id, entry: retained[0], receiptState: receipt?.state });
				if (config.row === "S15") {
					record("startup_awaiting_written");
					evidence.track(
						receipt!.written.then(
							() => record("startup_written_returned"),
							() => {},
						),
					);
				}
				setupArmed = true;
				if (config.stimulus === "print-startup") {
					pi.sendMessage(
						{ customType: "startup-extension-turn", content: setup, display: false },
						{ triggerTurn: true },
					);
				}
				record("session_start_returned");
			} catch (error) {
				startupFailure = toError(error);
				record("fixture_error", { error: startupFailure.message });
				throw error;
			}
		});
		if (config.interface === "legacy") {
			// This is the old extension input-hook workaround, waiting on the
			// REAL outstanding backing write. The production runner's unchanged
			// 30-second timeout, not the fixture, decides whether input overtakes it.
			pi.on("input", async () => {
				record("legacy_input_wait_started");
				await storage.drain();
				record("legacy_input_wait_finished");
			});
		}
	},
	cwd,
	new EventBus(),
	runtime,
	"startup-write-probe",
);
const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
const mock = createMockModel({
	handler: async context => {
		if (startupFailure) throw startupFailure;
		// Capture the separate backing read before a legacy release may publish.
		await evidence.recordNow("model_request", {
			purpose: "primary",
			model: `${model.provider}/${model.id}`,
			context,
			sessionId: session.sessionId,
		});
		firstModel.resolve();
		return { content: ["startup probe completed"], stopReason: "stop" };
	},
});
const setupModel = createMockModel({
	handler: context => {
		record("model_request", { purpose: "setup", context, sessionId: session.sessionId });
		return { content: ["setup probe completed"] };
	},
});
const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
modelRegistry.getApiKey = async (...args) => {
	if (setupArmed) {
		// A real scripted-provider request at an existing pre-claim setup
		// seam. Disabling optional product features cannot hide setup leakage.
		await setupModel
			.stream(model, { systemPrompt: [setup], messages: [] }, { apiKey: "startup-probe-not-a-secret" })
			.result();
	}
	return getApiKey(...args);
};
const agent = new ProbeAgent({
	getApiKey: () => "startup-probe-not-a-secret",
	initialState: { model, systemPrompt: [system], tools: [], messages: sessionManager.buildSessionContext().messages },
	convertToLlm,
	streamFn: mock.stream,
});
const settings = Settings.isolated({
	"compaction.enabled": false,
	"retry.enabled": false,
	"todo.enabled": false,
	"advisor.enabled": false,
	"edit.streamingAbort": true,
	"spelling.autocomplete": "off",
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings,
	modelRegistry,
	extensionRunner,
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
const dispose = session.dispose.bind(session);
const exitsDuringDispose =
	config.stimulus === "rpc" ||
	config.stimulus === "skill" ||
	config.stimulus === "abort-and-prompt" ||
	config.stimulus === "tui";
let disposing: Promise<void> | undefined;
session.dispose = () =>
	(disposing ??= (async () => {
		try {
			await evidence.dispose(dispose);
		} finally {
			// RPC and TUI exit inside their mode. Other modes return to the outer
			// recorder and must keep the reader alive for its final observations.
			if (exitsDuringDispose) await closeEvidence();
		}
	})());
const unsubscribe = session.subscribe(event => {
	if (event.type === "agent_start") record("agent_start", { purpose: "primary", sessionId: session.sessionId });
	else if (event.type === "agent_end" || event.type === "notice") record("session_event", { frame: event });
});
const heartbeat = setInterval(() => {
	evidence.sample();
	record("heartbeat", {
		holding: control.holding,
		barrierOpen: session.isStartupMessageBarrierOpen,
		receiptState: receipt?.state,
	});
}, 250);

async function closeEvidence(): Promise<void> {
	clearInterval(heartbeat);
	stopComposerInput();
	unsubscribe();
	control.release();
	await evidence.close();
}
const timeoutMs = config.holdMs + 90_000;

async function initialize(): Promise<void> {
	await initializeExtensions(session, {
		reportSendError: (action, error) => {
			startupFailure = error;
			record("fixture_error", { action, error: error.message });
		},
		reportRuntimeError: error => {
			record("extension_error", { error });
		},
	});
	if (startupFailure) throw startupFailure;
}

async function driveInternal(): Promise<void> {
	await initialize();
	record("stimulus", { stimulus: config.stimulus });
	if (!extensionApi) throw new Error("Startup extension was not loaded");
	const custom = { customType: "startup-probe-turn", content: input, display: true };
	switch (config.stimulus) {
		case "replace-fork": {
			const originalId = session.sessionId;
			const old = session.prompt(input, { throwOnDrop: true }).then(
				() => record("contract_violation", { error: "Old held input completed during fork" }),
				error => record("old_input_cancelled", { error: toError(error).message }),
			);
			await Bun.sleep(0);
			const changing = session.fork();
			await withTimeout(old, 5_000, "Fork did not cancel the old input before storage drain");
			const changed = await changing;
			record("fork_completed", { changed, originalId, sessionId: session.sessionId });
			await session.waitForIdle();
			return;
		}
		case "move-same-bucket":
		case "move-changed-bucket": {
			// The held input belongs to the same logical session and must survive the move
			// without starting before the startup note is written.
			const held = session.prompt(input, { throwOnDrop: true }).then(
				() => record("held_input_completed"),
				error => record("held_input_cancelled", { error: toError(error).message }),
			);
			const target = path.join(cwd, "moved-project");
			await fs.promises.mkdir(target, { recursive: true });
			const sameBucket = config.stimulus === "move-same-bucket";
			record("move_started", { target, sameBucket, ...moveState() });
			try {
				await session.moveSession(target, sameBucket ? sessionManager.getSessionDir() : undefined);
				record("move_completed", moveState());
			} catch (error) {
				record("move_refused", { error: toError(error).message, ...moveState() });
			}
			await held;
			await session.waitForIdle();
			return;
		}
		case "project-adopt":
			throw new Error("Project adoption is unreachable on this fork; the driver must record its source surface");
		case "relocate":
			await session.prompt(input);
			break;
		case "nonpersistent": {
			if (config.noBarrier) {
				await session.prompt(input);
			} else {
				const pending = session.prompt(input, { throwOnDrop: true }).catch(error => {
					record("nonpersistent_input_cancelled", { error: toError(error).message });
				});
				await Bun.sleep(config.holdMs);
				record("checkpoint", {
					label: "nonpersistent_still_closed",
					barrierOpen: session.isStartupMessageBarrierOpen,
				});
				await session.abort();
				await pending;
			}
			return;
		}
		case "sdk":
			await session.prompt(input);
			break;
		case "custom":
			await session.promptCustomMessage(custom);
			break;
		case "extension-user":
			await extensionApi.sendUserMessage(input);
			break;
		case "extension-custom":
			extensionApi.sendMessage(custom, { triggerTurn: true });
			break;
		case "irc":
		case "stranded-irc": {
			const release = config.stimulus === "stranded-irc" ? session.holdIrcWakes() : undefined;
			try {
				await session.deliverIrcMessage({
					id: config.probeId,
					from: "ProbePeer",
					to: "Main",
					body: input,
					ts: Date.now(),
				});
			} finally {
				release?.();
			}
			break;
		}
		case "notify":
			void session.queueLaunchCompletion(startupCompletion(session.sessionId, input)).catch(error => {
				startupFailure = toError(error);
				record("fixture_error", { error: startupFailure.message });
			});
			break;
		case "yield-receipt": {
			const delivery = session.yieldQueue.enqueueWithReceipt(
				LAUNCH_COMPLETION_MESSAGE_TYPE,
				startupCompletion(session.sessionId, input),
			);
			void delivery.then(
				() => record("delivery_committed"),
				error => record("delivery_rejected", { error: toError(error).message }),
			);
			await delivery;
			break;
		}
		case "scheduled":
			session.resumeAfterAskReanswer();
			break;
		case "resume":
			await session.resume();
			break;
		case "hidden":
			session.queueDeferredMessage({ role: "custom", ...custom, display: false, timestamp: Date.now() });
			break;
		case "stream-recovery":
			// A public Agent controller event, as emitted by the native edit
			// preview. It enters the session's real guard and raw continuation;
			// it does not call prompt or replace the guard with a test double.
			agent.emitExternalEvent({
				type: "tool_stream_update",
				toolCallId: "startup-probe-edit",
				toolName: "edit",
				update: { streaming: false, files: [{ path: "probe.txt", error: "Patch context did not match" }] },
			});
			break;
		case "header-recovery": {
			const message: AssistantMessage = {
				...createAssistantMessage(""),
				api: model.api,
				provider: model.provider,
				model: model.id,
			};
			const feed = agent.assistantEvent;
			if (!feed) throw new Error("Session did not install its assistant-event interceptor");
			feed(message, { type: "thinking_start", contentIndex: 0, partial: message });
			let interrupted = false;
			const abort = agent.abort.bind(agent);
			agent.abort = reason => {
				interrupted = true;
				abort(reason);
			};
			try {
				for (let index = 0; index < GEMINI_HEADER_RUNAWAY_THRESHOLD + 2 && !interrupted; index++) {
					feed(message, {
						type: "thinking_delta",
						contentIndex: 0,
						delta: `${prompt.render(headerTemplate, { index })}\n\n`,
						partial: message,
					});
					await Bun.sleep(0);
				}
			} finally {
				agent.abort = abort;
			}
			break;
		}
		case "follow-up":
			// This fork requires a provider-valid assistant/tool tail for follow-up-only drains.
			agent.appendMessage(createAssistantMessage("Previous turn completed"));
			await session.followUp(input);
			break;
		case "steer":
			await session.steer(input);
			break;
		case "aside":
			extensionApi.sendMessage(custom, { deliverAs: "aside" });
			break;
		default:
			throw new Error(`Internal driver cannot drive ${config.stimulus}`);
	}
	await firstModel.promise;
	await session.waitForIdle();
}

async function driveAcp(): Promise<void> {
	// Real newline-delimited ACP bytes in both directions, through the existing
	// JSON-RPC stream codec. The byte pipes are captured before decoding.
	const capture = (file: string) =>
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				fs.appendFileSync(path.join(config.out, file), chunk);
				controller.enqueue(chunk);
			},
		});
	const clientToAgent = capture("acp-client-to-host.raw");
	const agentToClient = capture("acp-host-to-client.raw");
	const client: Client = {
		requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
		sessionUpdate: async update => {
			record("acp_update", { update });
		},
	};
	const connection = new ClientSideConnection(
		() => client,
		ndJsonStream(clientToAgent.writable, agentToClient.readable),
	);
	const server = createAcpConnection(
		ndJsonStream(agentToClient.writable, clientToAgent.readable),
		async () => session,
	);
	try {
		await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
		const opened = await connection.newSession({ cwd, mcpServers: [] });
		if (startupFailure) throw startupFailure;
		record("stimulus", { stimulus: "acp", sessionId: opened.sessionId });
		const result = await connection.prompt({ sessionId: opened.sessionId, prompt: [{ type: "text", text: input }] });
		record("acp_result", { result });
	} finally {
		try {
			await session.dispose();
		} finally {
			await Promise.allSettled([clientToAgent.writable.close(), agentToClient.writable.close()]);
			void Promise.allSettled([connection.closed, server.closed]);
		}
	}
}

try {
	await withTimeout(
		(async () => {
			switch (config.stimulus) {
				case "rpc":
				case "skill":
				case "abort-and-prompt":
					await runRpcMode(session);
					break;
				case "print":
				case "print-startup": {
					const code = await runPrintMode(session, { mode: "json", initialMessage: input });
					if (code !== 0) throw new Error(`Print host returned ${code}`);
					break;
				}
				case "tui": {
					await initTheme();
					await Settings.init({ inMemory: true, cwd });
					const mode = new InteractiveMode(session, "startup-write-probe");
					await mode.init({ suppressWelcomeIntro: true });
					if (startupFailure) throw startupFailure;
					const state = {
						interface: "awaited InteractiveMode.init; public ctx.ui.getEditorText",
						lifecycle: "InteractiveMode.init completed",
					};
					record("composer_ready", state);
					process.send?.({ type: "composer_ready", state });
					await firstModel.promise;
					await session.waitForIdle();
					await storage.drain();
					await mode.shutdown();
					break;
				}
				case "acp":
					await driveAcp();
					break;
				default:
					await driveInternal();
			}
			if (startupFailure) throw startupFailure;
			record("final_location", { sessionId: session.sessionId, sessionFile: sessionManager.getSessionFile() });
			await storage.drain();
			await session.dispose();
		})(),
		timeoutMs,
		"Startup probe child timed out without completing the real host path",
	);
} catch (error) {
	record("fixture_error", { error: toError(error).message });
	control.release();
	await session.dispose().catch(() => {});
	process.exitCode = 2;
} finally {
	control.release();
	try {
		await closeEvidence();
	} finally {
		authStorage.close();
		process.disconnect?.();
	}
}
