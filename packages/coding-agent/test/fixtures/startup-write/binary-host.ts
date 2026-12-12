/**
 * Extension fixture loaded by the external omp binary with `-e`. It drives and observes
 * the binary's OWN host through `pi.pi` and public session methods. It imports only Bun,
 * node, static text, and workspace-free fixture modules; every workspace import below is
 * type-only and erased, so no source host code is loaded into the binary.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SQL } from "bun";
import { setupBinaryAcp } from "./binary-acp";
import { registerBinaryProbeProviders } from "./binary-models";
import { closeProbeClients, ProbeEvidence, parseProbeJsonl, probeErrorMessage, readBackingFile } from "./evidence";
import { defineHeldFileSessionStorage } from "./held-file-storage";
import { startupCompletion, type StartupProbeConfig } from "./inventory";
import { gateSqlClient, readSqlBacking } from "./sql-hold";
import { watchStartupRelease, WriteControl } from "./write-control";
import input from "./input.md" with { type: "text" };
import note from "./note.md" with { type: "text" };
import seedInput from "./seed.md" with { type: "text" };
import setup from "./setup.md" with { type: "text" };
import { replaceProbeMethod } from "./binary-acp-file";
import { registerProbeCommands, resetProbeSessionContext } from "./probe-commands";
import { observeComposerInput, observeLegacyComposer } from "./tui-probe";

export interface BinaryProbeConfig extends StartupProbeConfig {
	/** Loopback recorder base URL; the registered provider uses `${endpoint}/v1`. */
	endpoint: string;
	binaryMode: "rpc" | "print" | "tui" | "internal" | "scenario" | "acp";
	nativeCostRefusal?: boolean;
	modelId?: string;
}

/** Read through the config path variable; never a `*_FILE` variable, which the host redacts. */
export const BINARY_CONFIG_ENV = "STARTUP_PROBE_BINARY_CONFIG";

export default async function startupBinaryProbe(pi: ExtensionAPI): Promise<void> {
	const configPath = process.env[BINARY_CONFIG_ENV];
	if (!configPath) throw new Error(`${BINARY_CONFIG_ENV} is required`);
	const config = (await Bun.file(configPath).json()) as BinaryProbeConfig;
	// ACP builds each manager before this per-session factory; its own capture route applies.
	if (config.binaryMode === "acp") return setupBinaryAcp(pi, config);
	const evidence = new ProbeEvidence(config);
	try {
		await setupBinaryHost(pi, config, evidence);
	} catch (error) {
		try {
			await evidence.close();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Binary probe setup and cleanup failed");
		}
		throw error;
	}
}

async function setupBinaryHost(pi: ExtensionAPI, config: BinaryProbeConfig, evidence: ProbeEvidence): Promise<void> {
	const sdk = pi.pi;
	const record = evidence.record;
	const scenario = config.binaryMode === "scenario" ? (config.scenario ?? "startup") : undefined;
	const marker = scenario ? "rpc-startup-note" : config.probeId;
	const customType = scenario ? "rpc-startup-note" : "startup-write-probe";
	// The recorder answers this long poll at the first primary request it observes.
	const firstModel = () => fetch(`${config.endpoint}/control/first-model`).then(() => undefined);
	const control = new WriteControl(
		marker,
		config.holdMs,
		record,
		config.fault,
		config.manualRelease,
		config.interface === "legacy" ? firstModel() : undefined,
	);

	registerBinaryProbeProviders(pi, config);

	let storage: SessionStorage;
	let read: (file?: string) => Promise<{ file?: string; raw: string; entries: Record<string, unknown>[] }>;
	let closeStorage: () => Promise<void>;
	if (config.storage === "postgres") {
		if (!config.dsnFile || !config.table) throw new Error("PostgreSQL proof requires a DSN file and run-owned table");
		const dsn = (await Bun.file(config.dsnFile).text()).trim();
		const client = new SQL(dsn);
		const reader = new SQL(dsn);
		const table = config.table;
		// A variable, not a literal: the fork's lease table option must stay in the run's own namespace.
		const options = {
			client: gateSqlClient(client, table, control, record),
			adapter: "postgres" as const,
			table,
			leaseTable: `${table}_leases`,
			claims: true,
		};
		try {
			storage = await sdk.SqlSessionStorage.create(options);
		} catch (error) {
			try {
				await closeProbeClients(client, reader);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "Binary probe storage setup and cleanup failed");
			}
			throw error;
		}
		read = async file => {
			const raw = file ? await readSqlBacking(reader, table, file) : "";
			return { file, raw, entries: parseProbeJsonl(raw) };
		};
		closeStorage = () => closeProbeClients(client, reader);
		evidence.store = { storage, control, read, close: closeStorage };
		record("storage_identity", {
			storage: "postgres",
			table,
			dsnFile: config.dsnFile,
			identity: await reader.unsafe(
				"SELECT current_database() AS database, current_user AS role, inet_server_addr()::text AS server",
			),
		});
	} else {
		const Held = defineHeldFileSessionStorage(sdk.FileSessionStorage, sdk.IndexedSessionStorage);
		storage = config.noBarrier
			? new sdk.FileSessionStorage()
			: new Held(marker, config.holdMs, record, undefined, control);
		if (storage instanceof Held) await storage.initialize();
		read = readBackingFile;
		closeStorage = async () => {};
		evidence.store = { storage, control, read, close: closeStorage };
	}
	const arm = () => {
		control.arm();
		if ("arm" in storage && typeof storage.arm === "function") storage.arm();
	};

	const cwd = config.work;
	const sessionDir = path.join(cwd, "sessions");
	let manager: SessionManager | undefined;
	let resumedFile: string | undefined;
	if (config.stimulus !== "nonpersistent" && !config.fresh) {
		const seed = sdk.SessionManager.create(cwd, sessionDir, storage);
		const seedId = seed.appendMessage({ role: "user", content: seedInput, timestamp: Date.now() });
		if (config.nativeCostRefusal) {
			if (typeof seed.appendModelUsage !== "function")
				throw new Error(
					"Binary proof gap: SessionManager.appendModelUsage is required to seed recorded spend for P06",
				);
			// Explicit prior-history fixture, not a current provider call or injected CostGate.
			seed.appendModelUsage(
				{
					purpose: "startup-proof-prior-spend",
					api: "openai-completions",
					provider: "startup-proof",
					model: "probe",
					usage: {
						input: 1,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1,
						cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
					},
					stopReason: "stop",
				},
				{ sessionId: seed.getSessionId(), parentId: seedId },
			);
		}
		await seed.ensureOnDisk();
		await seed.flush();
		resumedFile = seed.getSessionFile();
		if (!resumedFile) throw new Error("Seed session did not allocate a backing path");
		await seed.close();
		manager = await sdk.SessionManager.open(resumedFile, sessionDir, storage, { initialCwd: cwd });
		if (config.scenario === "startup-switch") {
			// The shared switch scenario needs a second real journal in the binary's storage,
			// created before the CLI factory is intercepted.
			const successor = sdk.SessionManager.create(cwd, path.join(cwd, "successor"), storage);
			successor.appendMessage({ role: "user", content: seedInput, timestamp: Date.now() });
			await successor.ensureOnDisk();
			await successor.flush();
			await Bun.write(path.join(cwd, "successor.json"), JSON.stringify({ sessionFile: successor.getSessionFile() }));
			await successor.close();
		}
	}
	if (config.stimulus !== "nonpersistent") {
		const create = sdk.SessionManager.create;
		const descriptor = Object.getOwnPropertyDescriptor(sdk.SessionManager, "create");
		if (!descriptor) throw new Error("Binary proof gap: SessionManager.create has no restorable descriptor");
		const restoreCreate = replaceProbeMethod(
			sdk.SessionManager,
			"create",
			function (this: typeof sdk.SessionManager, ...args: Parameters<typeof create>) {
				restoreCreate();
				args[2] = storage;
				manager ??= create.apply(this, args);
				return manager;
			},
		);
	}
	let host: AgentSession | undefined;
	const register = sdk.AgentSession.prototype.registerSessionChangeCallback;
	const registerDescriptor = Object.getOwnPropertyDescriptor(
		sdk.AgentSession.prototype,
		"registerSessionChangeCallback",
	);
	if (!registerDescriptor) throw new Error("Binary proof gap: session capture has no restorable descriptor");
	const restoreRegister = replaceProbeMethod(
		sdk.AgentSession.prototype,
		"registerSessionChangeCallback",
		function (this: AgentSession, callback) {
			if (!host && (!manager || this.sessionManager === manager)) {
				host = this;
				restoreRegister();
				instrumentDisposal(this);
			}
			return register.call(this, callback);
		},
	);
	const live = (): AgentSession => {
		if (!host) throw new Error("The binary's actual CLI AgentSession was not captured");
		return host;
	};

	// Capture the host-installed callback before the constructor registers it. Restore every
	// descriptor after the one target construction; no replacement controller is installed.
	let headerCallback: ((message: AssistantMessage, event: AssistantMessageEvent) => void) | undefined;
	let restoreInterceptor = () => {};
	if (config.stimulus === "header-recovery") {
		const prototype = sdk.AgentSession.prototype;
		const addDisposer = prototype.addDisposer;
		const restoreAddDisposer = replaceProbeMethod(prototype, "addDisposer", function (this: AgentSession, dispose) {
			if (!manager || this.sessionManager === manager) {
				restoreAddDisposer();
				const agentPrototype = Object.getPrototypeOf(this.agent) as AgentSession["agent"];
				const setter = agentPrototype.setAssistantMessageEventInterceptor;
				if (typeof setter !== "function")
					throw new Error("Binary proof gap: no assistant event interceptor setter");
				const liveOrConstructingAgent = this.agent;
				restoreInterceptor = replaceProbeMethod(
					agentPrototype,
					"setAssistantMessageEventInterceptor",
					function (this: AgentSession["agent"], callback) {
						if (this === liveOrConstructingAgent) {
							headerCallback = callback;
							restoreInterceptor();
						}
						return setter.call(this, callback);
					},
				);
			}
			return addDisposer.call(this, dispose);
		});
		restoreInterceptor = restoreAddDisposer;
	}

	let capRevision = 0;
	const setCostCap = async (enabled: boolean) => {
		const file = path.join(config.out, "config.yml");
		const settings = (await Bun.file(file).json()) as Record<string, unknown>;
		const revision = `startup-proof/cap-${++capRevision}`;
		settings.session = { storage: "file", ...(enabled ? { maxCost: 1 } : {}) };
		settings.modelRoles = { judge: "typesafe/startup-probe-judge", "startup-probe-cap": revision };
		await Bun.write(file, JSON.stringify(settings));
		const deadline = performance.now() + 5_000;
		while (live().settings.getModelRole("startup-probe-cap") !== revision) {
			if (performance.now() >= deadline)
				throw new Error("Binary proof gap: live --config reload did not apply the cost-cap edit");
			await Bun.sleep(25);
		}
		record("cost_cap_configured", {
			enabled,
			revision,
			recordedSpend: live().sessionManager.getUsageStatistics().cost,
		});
	};

	let installed = false;
	let veto = false;
	let heldAt: number | undefined;
	const releaseInput = Promise.withResolvers<void>();
	let stopComposerInput = () => {};
	const { releaseWrite, releaseWatcher } = watchStartupRelease(cwd, control, config.holdMs, () => heldAt);
	const heartbeat = setInterval(() => {
		evidence.sample();
		record("heartbeat", {
			holding: control.holding,
			barrierOpen: host?.isStartupMessageBarrierOpen,
			sessionId: host?.sessionId,
		});
	}, 250);
	let unsubscribe = () => {};
	function instrumentDisposal(session: AgentSession): void {
		evidence.manager = session.sessionManager;
		evidence.targetFile = session.sessionManager.getSessionFile();
		const dispose = session.dispose.bind(session);
		let disposing: Promise<void> | undefined;
		session.dispose = options =>
			(disposing ??= (async () => {
				try {
					await evidence.dispose(() => dispose(options));
				} finally {
					clearInterval(heartbeat);
					releaseWatcher.close();
					stopComposerInput();
					unsubscribe();
					restoreInterceptor();
					try {
						await releaseWrite();
					} finally {
						await evidence.close();
					}
				}
			})());
	}
	const done = () => fs.writeFileSync(path.join(cwd, "internal-done"), "");
	const payload = { customType, content: note, display: true, details: { marker } };

	const install = async (ctx?: ExtensionContext) => {
		installed = true;
		record("barrier_installed", { sessionId: host?.sessionId });
		arm();
		if (config.interface === "legacy") {
			const returned = pi.sendMessage(payload);
			record("legacy_send_returned", { returnedType: typeof returned });
		} else {
			if (typeof pi.sendStartupMessage !== "function")
				throw new Error("This binary has no pi.sendStartupMessage; the startup interface cannot run");
			if (config.stimulus === "nonpersistent") {
				try {
					await pi.sendStartupMessage(payload);
					record("contract_violation", { error: "Nonpersistent startup operation returned a receipt" });
				} catch (error) {
					record("nonpersistent_refusal", {
						error: probeErrorMessage(error),
						barrierOpen: live().isStartupMessageBarrierOpen,
					});
				}
				return;
			}
			const receipt = await pi.sendStartupMessage(payload);
			evidence.observe(receipt);
			ctx?.ui.notify(`receipt:${receipt.entryId}`);
			evidence.track(
				receipt.written.then(
					written => {
						fs.writeFileSync(path.join(cwd, "receipt.json"), JSON.stringify(written));
						ctx?.ui.notify("startup written");
					},
					() => ctx?.ui.notify("startup cancelled"),
				),
			);
			if (config.row === "S15") {
				record("startup_awaiting_written");
				evidence.track(
					receipt.written.then(
						() => record("startup_written_returned"),
						() => {},
					),
				);
			}
		}
		await control.started.promise;
		heldAt = performance.now();
		const retained = live()
			.sessionManager.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === customType);
		if (retained.length !== 1) throw new Error(`Expected one retained startup note, got ${retained.length}`);
		record("note_retained", { entryId: retained[0].id, entry: retained[0] });
		ctx?.ui.notify("startup held");
	};

	const drive = async (): Promise<void> => {
		const session = live();
		const custom = { customType: "startup-probe-turn", content: input, display: true };
		record("stimulus", { stimulus: config.stimulus, label: "public method on the captured binary session" });
		switch (config.stimulus) {
			case "sdk":
			case "relocate":
				await session.prompt(input);
				break;
			case "custom":
				await session.promptCustomMessage(custom);
				break;
			case "extension-user":
				await pi.sendUserMessage(input);
				break;
			case "extension-custom":
				pi.sendMessage(custom, { triggerTurn: true });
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
				if (typeof session.queueLaunchCompletion !== "function")
					throw new Error("Unsupported on this binary: AgentSession.queueLaunchCompletion is absent");
				void session
					.queueLaunchCompletion(startupCompletion(session.sessionId, input))
					.catch(error => record("fixture_error", { error: probeErrorMessage(error) }));
				break;
			case "yield-receipt": {
				const delivery = session.yieldQueue.enqueueWithReceipt(
					"launch-completion",
					startupCompletion(session.sessionId, input),
				);
				void delivery.then(
					() => record("delivery_committed"),
					error => record("delivery_rejected", { error: probeErrorMessage(error) }),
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
				// Controller-event stimulus on the binary's own Agent, not native edit-engine proof.
				session.agent.emitExternalEvent({
					type: "tool_stream_update",
					toolCallId: "startup-probe-edit",
					toolName: "edit",
					update: { streaming: false, files: [{ path: "probe.txt", error: "Patch context did not match" }] },
				});
				break;
			case "header-recovery": {
				if (!headerCallback || session.model?.identity.class !== "gemini")
					throw new Error("Binary proof gap: no captured header guard callback or Gemini model identity");
				const thinking = { type: "thinking" as const, thinking: "" };
				const partial: AssistantMessage = {
					role: "assistant",
					content: [thinking],
					api: "openai-completions",
					provider: "startup-proof",
					model: config.modelId ?? "probe",
					timestamp: Date.now(),
					stopReason: "stop",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
				record("header_controller_stimulus", {
					label: "captured production assistant-interceptor callback, not native thinking-stream proof",
				});
				headerCallback(partial, { type: "thinking_start", contentIndex: 0, partial });
				// The reviewed guard trips at 64 distinct planning titles. Its actual notice below
				// must confirm activation; these bytes alone are not evidence that it ran.
				for (let index = 0; index < 66; index++) {
					const delta = `**Refining Stage ${index}**\n\nReworking module_${index} through render_${index}.\n\n`;
					thinking.thinking += delta;
					headerCallback(partial, { type: "thinking_delta", contentIndex: 0, delta, partial });
				}
				break;
			}
			case "follow-up": {
				// This fork requires a provider-valid assistant tail for a follow-up-only drain.
				const model = session.model;
				if (!model) throw new Error("Binary proof gap: follow-up needs the host's selected model");
				session.agent.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "Previous turn completed" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "stop",
					timestamp: Date.now(),
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				});
				await session.followUp(input);
				break;
			}
			case "steer":
				await session.steer(input);
				break;
			case "aside":
				pi.sendMessage(custom, { deliverAs: "aside" });
				break;
			case "replace-fork": {
				const originalId = session.sessionId;
				const old = session.prompt(input, { throwOnDrop: true }).then(
					() => record("contract_violation", { error: "Old held input completed during fork" }),
					error => record("old_input_cancelled", { error: probeErrorMessage(error) }),
				);
				await Bun.sleep(0);
				const changing = session.fork();
				const cancellationTimeout = Promise.withResolvers<void>();
				const timer = setTimeout(
					() => cancellationTimeout.reject(new Error("Fork did not cancel the old input before storage drain")),
					5_000,
				);
				try {
					await Promise.race([old, cancellationTimeout.promise]);
				} finally {
					clearTimeout(timer);
				}
				const changed = await changing;
				record("fork_completed", { changed, originalId, sessionId: session.sessionId });
				await session.waitForIdle();
				return;
			}
			case "move-same-bucket":
			case "move-changed-bucket": {
				const held = session.prompt(input, { throwOnDrop: true }).then(
					() => record("held_input_completed"),
					error => record("held_input_cancelled", { error: probeErrorMessage(error) }),
				);
				const target = path.join(cwd, "moved-project");
				await fs.promises.mkdir(target, { recursive: true });
				const sameBucket = config.stimulus === "move-same-bucket";
				const state = () => ({
					sessionId: session.sessionId,
					sessionFile: session.sessionManager.getSessionFile(),
					barrierOpen: session.isStartupMessageBarrierOpen,
				});
				record("move_started", { target, sameBucket, ...state() });
				try {
					await session.moveSession(target, sameBucket ? session.sessionManager.getSessionDir() : undefined);
					record("move_completed", state());
				} catch (error) {
					record("move_refused", { error: probeErrorMessage(error), ...state() });
				}
				await held;
				await session.waitForIdle();
				return;
			}
			case "nonpersistent": {
				if (config.noBarrier) {
					await session.prompt(input);
					return;
				}
				const pending = session.prompt(input, { throwOnDrop: true }).catch(error => {
					record("nonpersistent_input_cancelled", { error: probeErrorMessage(error) });
				});
				await Bun.sleep(config.holdMs);
				record("checkpoint", {
					label: "nonpersistent_still_closed",
					barrierOpen: session.isStartupMessageBarrierOpen,
				});
				await session.abort();
				await pending;
				return;
			}
			default:
				throw new Error(`Binary internal driver cannot drive ${config.stimulus}`);
		}
		await firstModel();
		await session.waitForIdle();
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			record("session_start");
			const session = live();
			if (resumedFile) {
				// Measured binary surface: the actual CLI host reloads the seeded journal.
				const switched = await session.switchSession(resumedFile, { keepModel: true });
				if (!switched) throw new Error("The binary host refused to reload the seeded journal");
			}
			await evidence.recordNow("host_capture", {
				capturedActualHost: ctx.sessionManager === session.sessionManager,
				managerUsesInjectedStorage: session.sessionManager === manager,
				resumedByPublicSwitch: Boolean(resumedFile),
			});
			if (config.stimulus !== "nonpersistent" && session.sessionManager !== manager)
				throw new Error("Binary proof gap: the actual CLI host does not own the injected production storage");
			if (config.nativeCostRefusal && session.sessionManager.getUsageStatistics().cost < 2)
				throw new Error("Binary proof gap: the actual host did not load the seeded prior spend for P06");
			const activeManager = session.sessionManager;
			evidence.targetFile = activeManager.getSessionFile();
			evidence.instrumentRecovery(activeManager);
			if (config.stimulus.startsWith("move-") && evidence.targetFile)
				evidence.followName = path.basename(evidence.targetFile);
			await evidence.recordNow(config.fresh ? "fresh" : "resumed", {
				sessionId: session.sessionId,
				sessionFile: evidence.targetFile,
			});
			if (scenario === "no-barrier-hook-setup-error") {
				session.modelRegistry.getApiKey = async () => {
					throw new Error("RPC probe setup failure");
				};
			}
			unsubscribe = session.subscribe(event => {
				if (event.type === "agent_start")
					record("agent_start", { purpose: "primary", sessionId: session.sessionId, barrierInstalled: installed });
				else if (event.type === "agent_end") {
					record("session_event", { frame: event });
					if (config.binaryMode === "tui") setTimeout(() => ctx.shutdown(), 0);
				} else if (event.type === "notice" && event.source === "loop-guard")
					record("header_guard_fired", { message: event.message });
			});
			if (config.stimulus === "relocate" && typeof storage.claimSession !== "function")
				throw new Error(
					"Binary proof gap: automatic sibling repair has no native ownership-claim capability; exact-head applicability review is required",
				);
			if (config.stimulus === "relocate" && typeof storage.claimSession === "function") {
				const originalId = session.sessionId;
				const claim = storage.claimSession.bind(storage);
				// Release the clean writer before installing the startup note: this fork has
				// no giveUpSessionClaim, and close after a failed publish can itself repair it.
				await activeManager.close();
				storage.claimSession = (id, file) => {
					if (id === originalId) {
						record("ownership_refused", { sessionId: id, file });
						return null;
					}
					return claim(id, file);
				};
				record("ownership_withdrawn", {
					sessionId: originalId,
					route: "clean SessionManager.close before startup",
				});
			}
			if (scenario) {
				void controls(ctx).catch(error => record("fixture_error", { error: probeErrorMessage(error) }));
				if (!scenario.startsWith("late") && !scenario.startsWith("no-barrier")) await install(ctx);
				return;
			}
			if (config.noBarrier) {
				record("no_barrier");
			} else await install();
			if (config.stimulus === "print-startup")
				pi.sendMessage(
					{ customType: "startup-extension-turn", content: setup, display: false },
					{ triggerTurn: true },
				);
			record("session_start_returned");
			if (config.binaryMode === "tui") {
				stopComposerInput = observeComposerInput(ctx.ui, input.trim(), record);
				void observeLegacyComposer(ctx.ui, record).catch(error => {
					const message = probeErrorMessage(error);
					record("fixture_error", { error: message });
					process.send?.({ type: "composer_error", error: message });
					ctx.shutdown();
				});
			}
			if (config.binaryMode === "internal")
				setTimeout(() => {
					void drive()
						.catch(error => record("fixture_error", { error: probeErrorMessage(error) }))
						.finally(done);
				}, 0);
		} catch (error) {
			record("fixture_error", { error: probeErrorMessage(error) });
			if (config.binaryMode === "internal") done();
			// A failed setup has nothing to type into; end the PTY host instead of waiting out its timeout.
			if (config.binaryMode === "tui") setTimeout(() => ctx.shutdown(), 0);
			throw error;
		}
	});
	if (config.interface === "legacy") {
		// The old extension input-hook workaround waits on the real outstanding write. The
		// binary's own handler timeout, not the fixture, decides whether input overtakes it.
		pi.on("input", async () => {
			record("legacy_input_wait_started");
			await storage.drain();
			record("legacy_input_wait_finished");
		});
	}

	// Ported controls of the shared RPC scenarios. Model outcomes and long turns are owned by
	// the driver's loopback recorder; "finish-model" releases its held response.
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
					await fetch(`${config.endpoint}/control/finish`, { method: "POST" });
					break;
				case "reset-context":
					void resetProbeSessionContext(live(), ctx).catch(error =>
						record("fixture_error", { error: probeErrorMessage(error) }),
					);
					break;
				case "irc":
					void live().deliverIrcMessage({
						id: Bun.randomUUIDv7(),
						from: "ProbePeer",
						to: "Main",
						body: "autonomous long turn",
						ts: Date.now(),
					});
					break;
				case "yield": {
					const session = live();
					if (typeof session.queueLaunchCompletion !== "function")
						throw new Error("Unsupported on this binary: AgentSession.queueLaunchCompletion is absent");
					void session
						.queueLaunchCompletion(startupCompletion(session.sessionId, "autonomous notice"))
						.catch(error => record("fixture_error", { error: probeErrorMessage(error) }));
					break;
				}
				case "cap":
					await setCostCap(true);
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
	if (!scenario) return;
	pi.on("session_before_switch", async () => (veto ? { cancel: true } : undefined));
	pi.on("input", async (event, ctx) => {
		if (scenario.includes("hook") && event.text.includes("replacement")) {
			ctx.ui.notify("input held");
			await releaseInput.promise;
		}
		if (scenario.startsWith("late") && !installed) {
			if (event.text.includes("autonomous before barrier")) {
				void live().deliverIrcMessage({
					id: Bun.randomUUIDv7(),
					from: "ProbePeer",
					to: "Main",
					body: "autonomous completed turn",
					ts: Date.now(),
				});
				await firstModel();
				await live().waitForIdle();
			}
			if (event.text.includes("cap before barrier")) {
				await setCostCap(true);
				await live().sendCustomMessage(
					{ customType: "cap-contender", content: note, display: false },
					{ triggerTurn: true },
				);
				await live().waitForIdle();
				await setCostCap(false);
			}
			await install(ctx);
		}
		ctx.ui.notify(`input:${event.text}`);
	});
	registerProbeCommands(pi);
}
