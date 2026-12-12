import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Agent, AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { GEMINI_HEADER_RUNAWAY_THRESHOLD } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	convertToLlm,
	type CustomMessagePayload,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/launch-completion";
import {
	StartupMessageBarrier,
	StartupMessageCancelledError,
} from "@oh-my-pi/pi-coding-agent/session/startup-message-barrier";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { parseJsonlLenient, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { HeldFileSessionStorage } from "./fixtures/startup-write/file-write-hold";
import { STARTUP_ADMISSION_CASES, startupCompletion } from "./fixtures/startup-write/inventory";
import { runStartupProbe } from "./fixtures/startup-write/run";
import seedPrompt from "./fixtures/startup-write/system.md" with { type: "text" };
import { inlineStartupExtensionRunner, useStartupSessionHarness } from "./helpers/startup-session-harness";
import { userMsg } from "./utilities";
import { indexedStartupManager } from "./helpers/startup-write-backend";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const sourceRoot = path.resolve(import.meta.dir, "../../..");

async function advanceRecoveryClock(ms: number): Promise<void> {
	vi.advanceTimersByTime(ms);
	for (let index = 0; index < 200; index++) await Promise.resolve();
}

async function waitForCondition(condition: () => boolean, description: string): Promise<void> {
	await withTimeout(
		(async () => {
			while (!condition()) {
				const next = Promise.withResolvers<void>();
				setImmediate(next.resolve);
				await next.promise;
			}
		})(),
		5_000,
		description,
	);
}

function holdImageNormalization() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const normalizeImages = imageLoading.normalizeModelContextImages;
	vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (images, options) => {
		const normalized = await normalizeImages(images, options);
		if (images?.length) {
			started.resolve();
			await release.promise;
		}
		return normalized;
	});
	return { started, release };
}

const barrierOpenGetter = Object.getOwnPropertyDescriptor(AgentSession.prototype, "isStartupMessageBarrierOpen")?.get;

function barrierOpen(session: AgentSession): boolean {
	if (!barrierOpenGetter) throw new Error("AgentSession has no startup barrier getter");
	return barrierOpenGetter.call(session) === true;
}

/**
 * After each claim-boundary check that sees the barrier open (a check made outside every admission
 * wait), queue one new startup note for the next microtask. A recovery that claims its run in the
 * same synchronous step as that check refuses the note as streaming; one that resumes a microtask
 * later starts its run while the new note is unwritten.
 */
function recloseAfterClaimChecks(session: AgentSession, limit: number): Promise<unknown>[] {
	const attempts: Promise<unknown>[] = [];
	Object.defineProperty(session, "isStartupMessageBarrierOpen", {
		configurable: true,
		get: () => {
			const open = barrierOpen(session);
			if (open && !session.hasAdmittedSubmission && attempts.length < limit) {
				const attempt = Promise.withResolvers<unknown>();
				attempts.push(attempt.promise);
				queueMicrotask(() => {
					session
						.sendStartupMessage({
							customType: "test.startup.reclosed",
							content: "Startup context re-closed at the claim boundary",
							display: false,
						})
						.then(attempt.resolve, attempt.resolve);
				});
			}
			return open;
		},
	});
	return attempts;
}

describe("startup admission inventory", () => {
	for (const { row, stimulus, route } of STARTUP_ADMISSION_CASES) {
		test(`S02 S15 ${row} ${stimulus}: ${route} cannot overtake the startup backing write`, async () => {
			await using directory = await TempDir.create("omp-startup-admission-");
			const result = await runStartupProbe({
				sourceRoot,
				out: directory.join("evidence"),
				interface: "startup",
				holdMs: 500,
				row,
				stimulus,
			});
			// The runner requires a real model call, one retained/backing entry
			// identity, the actual pre-write hold, and a real written receipt.
			// Missing capability is a fixture error, not an ordering-test pass.
			expect(result.errors, JSON.stringify(result)).toEqual([]);
			expect(result.verdict, JSON.stringify(result)).toBe("ordered");
			expect(result.exitCode).toBe(0);
		}, 65_000);
	}
});

describe("startup barrier transitions", () => {
	const harness = useStartupSessionHarness();
	const payload = { customType: "test.startup", content: "Retained startup context", display: true };
	const normalizingPayload: CustomMessagePayload = {
		customType: "test.normalizing",
		content: [
			{ type: "text", text: "Custom input retained across normalization and abort" },
			{
				type: "image",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
				mimeType: "image/png",
			},
		],
		display: false,
	};

	async function heldStartup(
		options: {
			vetoReplacement?: boolean;
			settings?: Record<string, unknown>;
			handler?: MockModelOptions["handler"];
		} = {},
	) {
		const marker = Bun.randomUUIDv7();
		const storage = new HeldFileSessionStorage(marker, 60_000, () => {});
		await storage.initialize();
		const directory = path.join(harness.cwd, marker);
		const seed = SessionManager.create(harness.cwd, directory, storage);
		seed.appendMessage(userMsg("Existing conversation"));
		await seed.ensureOnDisk();
		await seed.flush();
		const file = seed.getSessionFile()!;
		await seed.close();
		const manager = await SessionManager.open(file, directory, storage, { initialCwd: harness.cwd });
		const runner = options.vetoReplacement
			? await inlineStartupExtensionRunner(harness, manager, pi => {
					pi.on("session_before_switch", async () => ({ cancel: true }));
				})
			: undefined;
		const fixture = harness.create({
			sessionManager: manager,
			messages: manager.buildSessionContext().messages,
			mock: { handler: options.handler ?? (() => ({ content: ["Completed held input"] })) },
			agent: { convertToLlm },
			settings: { "todo.enabled": false, "advisor.enabled": false, ...options.settings },
			config: { extensionRunner: runner },
		});
		storage.arm();
		const receipt = await fixture.session.sendStartupMessage({ ...payload, details: { marker } });
		await storage.started.promise;
		return { ...fixture, manager, storage, receipt };
	}

	async function expectHeld(session: { isStreaming: boolean; hasAdmittedSubmission: boolean }, calls: unknown[]) {
		for (let index = 0; index < 200; index++) await Promise.resolve();
		expect(session.isStreaming).toBe(false);
		expect(session.hasAdmittedSubmission).toBe(true);
		expect(calls).toHaveLength(0);
	}

	test("S06 input abort keeps the same session barrier", async () => {
		const { session, manager, storage, receipt, mock } = await heldStartup();
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const original = session.prompt("Original input", { throwOnDrop: true }).catch(error => error);
		try {
			await expectHeld(session, mock.calls);
			await session.abort();
			expect(await original).toBeInstanceOf(Error);
			expect(dropped).toEqual(["Original input"]);
			expect(receipt.state.status).toBe("pending");
			await session.sendCustomMessage({ ...payload, customType: "test.ordinary", display: false });
			expect(
				manager.getEntries().some(entry => entry.type === "custom_message" && entry.customType === "test.ordinary"),
			).toBe(true);
			const later = session.prompt("Later input");
			await expectHeld(session, mock.calls);
			storage.release();
			await receipt.written;
			await later;
			expect(mock.calls).toHaveLength(1);
			const context = JSON.stringify(mock.calls[0].context.messages);
			expect(context).toContain("Later input");
			expect(context).not.toContain("Original input");
			const entries = parseJsonlLenient<SessionEntry>(await Bun.file(manager.getSessionFile()!).text());
			expect(entries.filter(entry => entry.id === receipt.entryId)).toHaveLength(1);
		} finally {
			storage.release();
		}
	});

	test("S07 abort then prompt holds the replacement input on the same note", async () => {
		const { session, storage, receipt, mock } = await heldStartup();
		const original = session
			.promptCustomMessage({ ...payload, content: "Original skill" }, { throwOnDrop: true })
			.catch(error => error);
		try {
			await expectHeld(session, mock.calls);
			await session.abort();
			expect(await original).toBeInstanceOf(Error);
			const replacement = session.promptCustomMessage({ ...payload, content: "Replacement skill" });
			await expectHeld(session, mock.calls);
			expect(session.isStartupMessageBarrierOpen).toBe(false);
			storage.release();
			await replacement;
			expect(mock.calls).toHaveLength(1);
			const context = JSON.stringify(mock.calls[0].context.messages);
			expect(context).toContain("Replacement skill");
			expect(context).not.toContain("Original skill");
			expect(receipt.state.status).toBe("written");
		} finally {
			storage.release();
		}
	});

	test.each(["new", "switch", "fork"] as const)(
		"S08 successful %s replacement cancels old waits before draining",
		async replacement => {
			const { session, manager, storage, receipt, mock } = await heldStartup();
			const originalId = session.sessionId;
			let target: string | undefined;
			if (replacement === "switch") {
				const successor = SessionManager.create(harness.cwd, path.join(harness.cwd, Bun.randomUUIDv7()));
				successor.appendMessage(userMsg("Successor conversation"));
				await successor.ensureOnDisk();
				target = successor.getSessionFile()!;
				await successor.close();
			}
			const original = session.prompt("Abandoned input", { throwOnDrop: true }).catch(error => error);
			const cancelled = receipt.written.catch(error => error);
			try {
				await expectHeld(session, mock.calls);
				const changing =
					replacement === "new"
						? session.newSession()
						: replacement === "switch"
							? session.switchSession(target!)
							: session.fork();
				expect(
					await withTimeout(original, 5_000, "Old admission did not cancel before replacement storage drain"),
				).toBeInstanceOf(Error);
				expect(mock.calls).toHaveLength(0);
				storage.release();
				expect(await changing).toBe(true);
				expect(session.sessionId).not.toBe(originalId);
				expect(["written", "cancelled"]).toContain(receipt.state.status);
				if (receipt.state.status === "cancelled") {
					expect(await cancelled).toBeInstanceOf(StartupMessageCancelledError);
				}
				expect(session.isStartupMessageBarrierOpen).toBe(true);
				await manager.flush();
				expect(mock.calls).toHaveLength(0);
			} finally {
				storage.release();
			}
		},
	);

	test("S09 cancelled replacement preserves the old barrier", async () => {
		const { session, storage, receipt, mock } = await heldStartup({ vetoReplacement: true });
		try {
			const originalId = session.sessionId;
			expect(await session.newSession()).toBe(false);
			expect(session.sessionId).toBe(originalId);
			expect(receipt.state.status).toBe("pending");
			const input = session.prompt("Input after veto");
			await expectHeld(session, mock.calls);
			storage.release();
			await input;
			expect(mock.calls).toHaveLength(1);
			expect(receipt.state.status).toBe("written");
		} finally {
			storage.release();
		}
	});

	test("S10 clear context cannot remove the pending startup barrier and abort cancels its wait", async () => {
		const { session, manager, storage, receipt, mock } = await heldStartup();
		try {
			const clearing = session.resetSessionContext();
			await expectHeld(session, mock.calls);
			expect(
				session.messages.some(message => message.role === "custom" && message.customType === payload.customType),
			).toBe(true);
			expect(manager.getEntries().some(entry => entry.type === "reset_boundary")).toBe(false);
			await session.abort();
			expect(await clearing).toBeUndefined();
			expect(session.isStartupMessageBarrierOpen).toBe(false);
			const retry = session.resetSessionContext();
			await expectHeld(session, mock.calls);
			storage.release();
			expect(await retry).toBeDefined();
			expect(receipt.state.status).toBe("written");
			expect(manager.getEntries().some(entry => entry.id === receipt.entryId)).toBe(true);
			expect(session.messages).toEqual([]);
		} finally {
			storage.release();
		}
	});

	test.each(["beginDispose", "dispose"] as const)(
		"S11 S12 %s cancels held admissions before the backing write drains",
		async disposal => {
			const { session, storage, receipt, mock } = await heldStartup();
			const input = session.prompt("Never starts", { throwOnDrop: true }).catch(error => error);
			const cancelled = receipt.written.catch(error => error);
			const waiting = session.waitForStartupMessageBarrier();
			try {
				await expectHeld(session, mock.calls);
				const disposing = disposal === "dispose" ? session.dispose() : session.beginDispose();
				expect(await withTimeout(input, 5_000, "Disposal drained before cancelling admission")).toBeInstanceOf(
					Error,
				);
				expect(await cancelled).toBeInstanceOf(StartupMessageCancelledError);
				expect(await waiting).toBe("aborted");
				storage.release();
				await disposing;
				expect(mock.calls).toHaveLength(0);
				expect(receipt.state.status).toBe("cancelled");
			} finally {
				storage.release();
			}
		},
	);

	test("S13 no barrier preserves direct, custom and queued turns", async () => {
		const { session, mock } = harness.create({
			mock: { handler: () => ({ content: ["Completed ordinary input"] }) },
			agent: { convertToLlm },
			settings: { "todo.enabled": false, "advisor.enabled": false },
		});
		await session.prompt("Ordinary prompt");
		await session.promptCustomMessage({ ...payload, content: "Ordinary custom prompt" });
		await session.followUp("Ordinary follow-up");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(3);
		expect(session.isStartupMessageBarrierOpen).toBe(true);
	});

	test.each(["triggerTurn", "aside"] as const)(
		"S13 no-barrier %s retains custom input when normalization outlasts abort",
		async delivery => {
			const streaming = Promise.withResolvers<void>();
			const { session, sessionManager, mock } = harness.create({
				mock: {
					responses: [
						() => {
							streaming.resolve();
							return { content: ["Interrupted work"], delayMs: 60_000 };
						},
					],
					handler: () => ({ content: ["Completed retained custom input"] }),
				},
				agent: { convertToLlm },
				settings: { "todo.enabled": false, "advisor.enabled": false },
			});
			const originalId = session.sessionId;
			const running = session.prompt("Start the interrupted turn");
			await withTimeout(streaming.promise, 5_000, "The original model run never started");
			const normalization = holdImageNormalization();
			const sending = session.sendCustomMessage(
				normalizingPayload,
				delivery === "triggerTurn" ? { triggerTurn: true } : { deliverAs: "aside" },
			);
			try {
				await withTimeout(normalization.started.promise, 5_000, "Custom input never entered image normalization");
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
				normalization.release.resolve();
				expect(await sending).toBe(delivery === "triggerTurn");
				await session.waitForIdle();
				expect(session.sessionId).toBe(originalId);
				expect(session.isStreaming).toBe(false);
				expect(mock.calls).toHaveLength(delivery === "triggerTurn" ? 2 : 1);
				expect(
					sessionManager
						.getEntries()
						.filter(
							entry => entry.type === "custom_message" && entry.customType === normalizingPayload.customType,
						),
				).toHaveLength(1);
				if (delivery === "aside") await session.prompt("Resume with the retained custom input");
				expect(JSON.stringify(mock.calls[1].context.messages)).toContain(
					"Custom input retained across normalization and abort",
				);
				expect(session.getLastAssistantText()).toBe("Completed retained custom input");
			} finally {
				normalization.release.resolve();
				await session.abort({ reason: "internal" });
				await running;
				await sending.catch(() => {});
			}
		},
	);

	test("S06 startup-held custom input stays cancelled when normalization outlasts abort", async () => {
		const { session, manager, storage, receipt, mock } = await heldStartup();
		const normalization = holdImageNormalization();
		const sending = session.sendCustomMessage(normalizingPayload, { triggerTurn: true });
		try {
			await expectHeld(session, mock.calls);
			storage.release();
			await receipt.written;
			await withTimeout(normalization.started.promise, 5_000, "Released custom input never entered normalization");
			await session.abort();
			normalization.release.resolve();
			expect(await sending).toBe(false);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(0);
			expect(receipt.state.status).toBe("written");
			await session.prompt("Later input after the cancelled custom send");
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0].context.messages)).not.toContain(
				"Custom input retained across normalization and abort",
			);
			expect(
				manager
					.getEntries()
					.filter(entry => entry.type === "custom_message" && entry.customType === normalizingPayload.customType),
			).toHaveLength(0);
		} finally {
			storage.release();
			normalization.release.resolve();
			await sending.catch(() => {});
		}
	});

	test("S13 plain triggerTurn still retries an empty stop when the SDK sets acceptTerminalEmptyStop", async () => {
		let attempts = 0;
		const { session, mock } = harness.create({
			mock: {
				handler: () =>
					++attempts === 1
						? { content: [], stopReason: "stop", usage: { output: 0, cacheRead: 100 } }
						: { content: ["Recovered ordinary triggerTurn output"] },
			},
			agent: { convertToLlm },
			settings: { "todo.enabled": false, "advisor.enabled": false },
		});
		await session.sendCustomMessage(payload, { triggerTurn: true, acceptTerminalEmptyStop: true });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		const output = session.messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
				: [],
		);
		expect(output).toEqual(["Recovered ordinary triggerTurn output"]);
	});

	test("S13 no-barrier extension send rejects a busy claim without waiting for the streaming run", async () => {
		const preparing = Promise.withResolvers<void>();
		const releaseSetup = Promise.withResolvers<void>();
		const streaming = Promise.withResolvers<void>();
		const releaseRun = Promise.withResolvers<void>();
		const manager = SessionManager.inMemory(harness.cwd);
		let sendMessage!: ExtensionAPI["sendMessage"];
		const runner = await inlineStartupExtensionRunner(harness, manager, pi => {
			sendMessage = pi.sendMessage.bind(pi);
			pi.on("before_agent_start", async () => {
				preparing.resolve();
				await releaseSetup.promise;
			});
		});
		const { session, agent, mock } = harness.create({
			sessionManager: manager,
			config: { extensionRunner: runner },
			agent: { convertToLlm },
			settings: { "todo.enabled": false, "advisor.enabled": false },
			mock: {
				handler: async () => {
					streaming.resolve();
					await releaseRun.promise;
					return { content: ["Finished the other run"] };
				},
			},
		});
		let sendTask: Promise<unknown> | undefined;
		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			trackExtensionSend: task => {
				sendTask = task;
				void task.catch(() => {});
			},
		});
		let running: Promise<void> | undefined;
		try {
			sendMessage({ ...payload, attribution: "user" }, { triggerTurn: true });
			await withTimeout(preparing.promise, 5_000, "Extension send never entered turn setup");
			running = agent.prompt(userMsg("Another run owns the agent"));
			await withTimeout(streaming.promise, 5_000, "The competing model run never started");
			releaseSetup.resolve();
			await expect(
				withTimeout(sendTask!, 1_000, "No-barrier extension send waited for the busy run"),
			).rejects.toBeInstanceOf(AgentBusyError);
			expect(agent.state.isStreaming).toBe(true);
			expect(mock.calls).toHaveLength(1);
			expect(session.isStartupMessageBarrierOpen).toBe(true);
		} finally {
			releaseSetup.resolve();
			releaseRun.resolve();
			await running;
			await sendTask?.catch(() => {});
		}
	});

	test.each(["streaming-edit", "gemini-header"] as const)(
		"I09 %s recovery rechecks a re-closed barrier at its final claim boundary",
		async recovery => {
			const interceptor = vi.spyOn(Agent.prototype, "setAssistantMessageEventInterceptor");
			const barrierAtModel: boolean[] = [];
			const host: { session?: AgentSession } = {};
			const { session, agent, storage, receipt, mock } = await heldStartup({
				settings:
					recovery === "streaming-edit"
						? { "edit.streamingAbort": true }
						: { "model.loopGuard.enabled": true, "model.loopGuard.toolCallReminder": true },
				handler: () => {
					if (!host.session) throw new Error("Recovery invoked the model before the host was initialized");
					barrierAtModel.push(barrierOpen(host.session));
					return { content: ["Recovered after the startup note"] };
				},
			});
			host.session = session;
			const barrierAtClaim: boolean[] = [];
			const continueRun = agent.continue.bind(agent);
			vi.spyOn(agent, "continue").mockImplementation(signal => {
				barrierAtClaim.push(barrierOpen(session));
				return continueRun(signal);
			});
			const attempts = recloseAfterClaimChecks(session, 2);
			try {
				if (recovery === "streaming-edit") {
					agent.emitExternalEvent({
						type: "tool_stream_update",
						toolCallId: "startup-recovery-edit",
						toolName: "edit",
						update: { streaming: false, files: [{ path: "probe.txt", error: "Patch context did not match" }] },
					});
				} else {
					const model = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" }).model;
					agent.setModel(model);
					const feed = interceptor.mock.calls.findLast(([callback]) => callback !== undefined)?.[0];
					if (!feed) throw new Error("Session did not install its assistant-event interceptor");
					const abort = vi.spyOn(agent, "abort");
					const message: AssistantMessage = {
						...createAssistantMessage(""),
						api: model.api,
						provider: model.provider,
						model: model.id,
					};
					feed(message, { type: "thinking_start", contentIndex: 0, partial: message });
					const deltas = GEMINI_HEADER_RUNAWAY_THRESHOLD + 2;
					for (let index = 0; index < deltas && abort.mock.calls.length === 0; index++) {
						feed(message, {
							type: "thinking_delta",
							contentIndex: 0,
							delta: `**Refining Stage ${index}**\n\nReworking module_${index} through render_${index}.\n\n`,
							partial: message,
						});
					}
					expect(abort).toHaveBeenCalledTimes(1);
				}
				await expectHeld(session, mock.calls);
				storage.release();
				await receipt.written;
				await waitForCondition(() => mock.calls.length > 0, "Recovery never continued after the startup write");
				await session.waitForIdle();
				await Promise.all(attempts);
				expect(attempts).toHaveLength(2);
				expect(barrierAtClaim).toEqual([true]);
				expect(barrierAtModel).toEqual([true]);
				const recoveryType =
					recovery === "streaming-edit" ? "streaming-edit-recovery" : "gemini-tool-call-reminder";
				expect(
					session.messages.some(message => message.role === "custom" && message.customType === recoveryType),
				).toBe(true);
			} finally {
				Reflect.deleteProperty(session, "isStartupMessageBarrierOpen");
				storage.release();
			}
		},
	);

	test("S06 I05 abort preserves a pending IRC wake and publication rearms one turn", async () => {
		const { session, storage, receipt, mock } = await heldStartup();
		try {
			await session.deliverIrcMessage({
				id: "startup-irc-after-abort",
				from: "ProbePeer",
				to: "Main",
				body: "IRC work retained across abort",
				ts: Date.now(),
			});
			await session.abort();
			expect(mock.calls).toHaveLength(0);
			expect(session.isStreaming).toBe(false);
			expect(receipt.state.status).toBe("pending");
			storage.release();
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("IRC work retained across abort");
		} finally {
			storage.release();
		}
	});

	test("S06 I06 an aborted idle flush keeps its queued delivery receipt for the written note", async () => {
		const { session, storage, receipt, mock } = await heldStartup();
		const delivery = session.yieldQueue.enqueueWithReceipt(
			LAUNCH_COMPLETION_MESSAGE_TYPE,
			startupCompletion(session.sessionId, "Queued delivery after startup"),
		);
		let delivered = false;
		const outcome = delivery.then(
			() => {
				delivered = true;
			},
			error => error,
		);
		const flushing = session.yieldQueue.flush("idle");
		try {
			await expectHeld(session, mock.calls);
			await session.abort();
			await flushing;
			expect(delivered).toBe(false);
			expect(session.yieldQueue.has(LAUNCH_COMPLETION_MESSAGE_TYPE)).toBe(true);
			const retry = session.yieldQueue.flush("idle");
			await expectHeld(session, mock.calls);
			storage.release();
			await receipt.written;
			await retry;
			expect(await outcome).toBeUndefined();
			await session.waitForIdle();
			expect(delivered).toBe(true);
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("Queued delivery after startup");
		} finally {
			storage.release();
		}
	});

	test.each(["abort", "replacement"] as const)(
		"I05 a pooled-yield rebuild followed by %s retains only the live session's wake",
		async ending => {
			const rebuilding = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let blockNext = false;
			const { session, mock } = harness.create({
				agent: { convertToLlm },
				mock: { handler: () => ({ content: ["Retained IRC wake completed"] }) },
				config: {
					rebuildSystemPrompt: async () => {
						if (blockNext) {
							blockNext = false;
							rebuilding.resolve();
							await release.promise;
						}
						return { systemPrompt: [seedPrompt] };
					},
				},
			});
			await session.setWorkPoolYieldItems([{ id: "startup-pool", index: 1 }]);
			blockNext = true;
			const clearing = session.setWorkPoolYieldItems([]);
			try {
				await rebuilding.promise;
				await session.deliverIrcMessage({
					id: "rebuild-held-wake",
					from: "ProbePeer",
					to: "Main",
					body: "IRC retained across a cancelled pooled-yield rebuild wait",
					ts: Date.now(),
				});
				await waitForCondition(() => session.isStreaming, "IRC never reserved its pooled-rebuild wait");
				expect(mock.calls).toHaveLength(0);
				if (ending === "abort") {
					await session.abort();
					release.resolve();
					await clearing;
					await session.waitForIdle();
					expect(mock.calls).toHaveLength(1);
					expect(JSON.stringify(mock.calls[0].context.messages)).toContain(
						"IRC retained across a cancelled pooled-yield rebuild wait",
					);
				} else {
					const epoch = session.sessionId;
					const replacing = session.newSession();
					await waitForCondition(() => session.sessionId !== epoch, "replacement never committed its transcript");
					release.resolve();
					await replacing;
					await clearing;
					await session.waitForIdle();
					expect(mock.calls).toHaveLength(0);
					expect(JSON.stringify(session.messages)).not.toContain(
						"IRC retained across a cancelled pooled-yield rebuild wait",
					);
				}
			} finally {
				release.resolve();
				await clearing;
			}
		},
	);

	test("I06 a non-turn idle delivery still folds while the startup note is unwritten", async () => {
		const { session, storage, receipt, mock } = await heldStartup();
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		const delivery = session.yieldQueue.enqueueWithReceipt(
			LAUNCH_COMPLETION_MESSAGE_TYPE,
			startupCompletion(session.sessionId, "Background context without a turn"),
		);
		try {
			await session.yieldQueue.flush("idle");
			await delivery;
			expect(mock.calls).toHaveLength(0);
			expect(receipt.state.status).toBe("pending");
			expect(session.isStartupMessageBarrierOpen).toBe(false);
			expect(JSON.stringify(session.messages)).toContain("Background context without a turn");
		} finally {
			storage.release();
		}
	});

	test("I08 I10 hidden message batches keep their order through startup admission", async () => {
		const { session, storage, mock } = await heldStartup();
		session.queueDeferredMessage({
			role: "custom",
			customType: "startup.batch.first",
			content: "First hidden batch member",
			display: false,
			timestamp: Date.now(),
		});
		session.queueDeferredMessage({
			role: "custom",
			customType: "startup.batch.second",
			content: "Second hidden batch member",
			display: false,
			timestamp: Date.now(),
		});
		try {
			await expectHeld(session, mock.calls);
			storage.release();
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			const messages = JSON.stringify(mock.calls[0].context.messages);
			const first = messages.indexOf("First hidden batch member");
			expect(first).toBeGreaterThanOrEqual(0);
			expect(messages.indexOf("Second hidden batch member")).toBeGreaterThan(first);
		} finally {
			storage.release();
		}
	});

	test("S03 a failed append stays closed until the host timer recovers the same note", async () => {
		const { manager, backend } = await indexedStartupManager(harness.cwd);
		const { session, agent } = harness.create({
			sessionManager: manager,
			settings: { "todo.enabled": false, "advisor.enabled": false },
		});
		await manager.flush();
		const events: string[] = [];
		session.subscribe(event => events.push(event.type));
		const recover = vi.spyOn(manager, "recoverPersistenceFromCurrentState");
		const recoveryGate = Promise.withResolvers<void>();
		backend.writeStarted = Promise.withResolvers<void>();
		backend.holdNextWrite = recoveryGate;
		backend.failAppends = 1;
		const acquisition = session.sendStartupMessage(payload);
		expect(session.isStartupMessageBarrierOpen).toBe(false);
		const receipt = await acquisition;
		try {
			await withTimeout(backend.writeStarted.promise, 5_000, "Startup recovery timer did not run");
			expect(recover).toHaveBeenCalledTimes(1);
			expect(session.isStartupMessageBarrierOpen).toBe(false);
			expect(receipt.state).toMatchObject({ status: "pending", attempts: 2 });
			expect((backend.files.get(manager.getSessionFile()!) ?? "").includes(receipt.entryId)).toBe(false);
			recoveryGate.resolve();
			const written = await withTimeout(receipt.written, 5_000, "Startup write was not confirmed");
			expect(written).toEqual({
				entryId: receipt.entryId,
				sessionId: manager.getSessionId(),
				sessionFile: manager.getSessionFile()!,
			});
			expect(receipt.state).toMatchObject({ status: "written", attempts: 2 });
			expect(session.isStartupMessageBarrierOpen).toBe(true);
			const stored = parseJsonlLenient<SessionEntry>(backend.files.get(written.sessionFile) ?? "");
			const storedNotes = stored.filter(entry => entry.type === "custom_message" && entry.id === receipt.entryId);
			expect(storedNotes).toHaveLength(1);
			expect(manager.getEntries().filter(entry => entry.id === receipt.entryId)).toHaveLength(1);
			const startupMessages = agent.state.messages.filter(
				message => message.role === "custom" && message.customType === payload.customType,
			);
			expect(startupMessages).toHaveLength(1);
			expect(events.filter(type => type === "message_start" || type === "message_end")).toEqual([
				"message_start",
				"message_end",
			]);
		} finally {
			recoveryGate.resolve();
		}
	});

	test("S05 recovery is single-flight with capped backoff, and a no-op recovery never opens", async () => {
		const { manager, backend } = await indexedStartupManager(harness.cwd);
		const { session } = harness.create({
			sessionManager: manager,
			settings: { "todo.enabled": false, "advisor.enabled": false },
		});
		await manager.flush();
		const attempts: PromiseWithResolvers<void>[] = [];
		const recover = vi.spyOn(manager, "recoverPersistenceFromCurrentState").mockImplementation(() => {
			const attempt = Promise.withResolvers<void>();
			attempts.push(attempt);
			return attempt.promise;
		});
		vi.useFakeTimers();
		try {
			backend.failAppends = 1;
			const receipt = await session.sendStartupMessage(payload);
			await advanceRecoveryClock(0);
			expect(receipt.state.status).toBe("failed");
			await advanceRecoveryClock(249);
			expect(attempts).toHaveLength(0);
			await advanceRecoveryClock(1);
			expect(attempts).toHaveLength(1);
			await advanceRecoveryClock(50_000);
			expect(attempts).toHaveLength(1);
			expect(session.isStartupMessageBarrierOpen).toBe(false);

			for (const [index, delay] of [500, 1_000, 2_000, 4_000, 5_000, 5_000].entries()) {
				if (index === 0) attempts[index].resolve();
				else attempts[index].reject(new Error("Recovery is still unavailable"));
				await advanceRecoveryClock(0);
				expect(session.isStartupMessageBarrierOpen).toBe(false);
				expect(receipt.state.status).not.toBe("written");
				await advanceRecoveryClock(delay - 1);
				expect(attempts).toHaveLength(index + 1);
				await advanceRecoveryClock(1);
				expect(attempts).toHaveLength(index + 2);
			}

			expect(recover).toHaveBeenCalledTimes(7);
			expect(receipt.state.status).not.toBe("written");
			expect(session.isStartupMessageBarrierOpen).toBe(false);
		} finally {
			session.beginDispose();
			for (const attempt of attempts) attempt.resolve();
			vi.useRealTimers();
			recover.mockRestore();
			await manager.recoverPersistenceFromCurrentState();
		}
	});

	test("S17 nonpersistent startup refusal installs a closed barrier without an entry or recovery timer", async () => {
		const { session, sessionManager } = harness.create();
		const recover = vi.spyOn(sessionManager, "recoverPersistenceFromCurrentState");
		vi.useFakeTimers();
		try {
			const acquisition = session.sendStartupMessage(payload);
			expect(session.isStartupMessageBarrierOpen).toBe(false);
			await expect(acquisition).rejects.toThrow("persistent session");
			expect(sessionManager.getEntries().filter(entry => entry.type === "custom_message")).toEqual([]);
			await expect(session.sendStartupMessage(payload)).rejects.toThrow("already pending");
			const abort = new AbortController();
			let admitted = false;
			const waiting = session.waitForStartupMessageBarrier(abort.signal).then(result => {
				admitted = result === "open";
				return result;
			});
			await advanceRecoveryClock(60_000);
			expect(admitted).toBe(false);
			expect(session.isStartupMessageBarrierOpen).toBe(false);
			expect(recover).not.toHaveBeenCalled();
			abort.abort();
			expect(await waiting).toBe("aborted");
		} finally {
			vi.useRealTimers();
		}
	});

	test("ordinary nonpersistent messages keep the session open without startup recovery", async () => {
		const { session, sessionManager, agent } = harness.create();
		const recover = vi.spyOn(sessionManager, "recoverPersistenceFromCurrentState");
		await session.sendCustomMessage(payload);
		expect(session.isStartupMessageBarrierOpen).toBe(true);
		expect(await session.waitForStartupMessageBarrier()).toBe("open");
		expect(agent.state.messages).toContainEqual(
			expect.objectContaining({ role: "custom", content: payload.content }),
		);
		expect(sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom_message", content: payload.content }),
		);
		expect(recover).not.toHaveBeenCalled();
	});

	test.each(["normalization", "append acquisition"] as const)(
		"a failure during %s stays closed without pretending a backing write is pending",
		async failureAt => {
			const { manager } = await indexedStartupManager(harness.cwd, false);
			const { session, agent } = harness.create({
				sessionManager: manager,
				settings: { "todo.enabled": false, "advisor.enabled": false },
			});
			const recover = vi.spyOn(manager, "recoverPersistenceFromCurrentState");
			const failure = new Error("Payload normalization failed");
			const input =
				failureAt === "normalization"
					? {
							get content(): string {
								throw failure;
							},
						}
					: payload;
			if (failureAt === "append acquisition") manager.seal();
			vi.useFakeTimers();
			try {
				const acquisition = session.sendStartupMessage(input);
				expect(session.isStartupMessageBarrierOpen).toBe(false);
				const error = await acquisition.catch(error => error);
				if (failureAt === "normalization") expect(error).toBe(failure);
				else expect(error).toBeInstanceOf(Error);
				await advanceRecoveryClock(60_000);
				expect(session.isStartupMessageBarrierOpen).toBe(false);
				expect(manager.getEntries().filter(entry => entry.type === "custom_message")).toEqual([]);
				expect(agent.state.messages.filter(message => message.role === "custom")).toEqual([]);
				expect(recover).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	async function startupReplacementFixture() {
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(harness.cwd, path.join(harness.cwd, "replacement-sessions"), storage);
		const fixture = harness.create({
			sessionManager: manager,
			settings: { "todo.enabled": false, "advisor.enabled": false },
		});
		await manager.flush();
		const recover = vi.spyOn(manager, "recoverPersistenceFromCurrentState");
		const publish = vi.spyOn(storage, "writeLinesAtomic");
		vi.spyOn(storage, "writeLinesSync").mockImplementationOnce(() => {
			throw new Error("Initial startup write failed");
		});
		return { ...fixture, manager, recover, publish };
	}

	test("a partial replacement that loses the retained entry cancels instead of rewriting the successor forever", async () => {
		const { session, manager, recover, publish } = await startupReplacementFixture();
		vi.useFakeTimers();
		try {
			const receipt = await session.sendStartupMessage(payload);
			await advanceRecoveryClock(0);
			expect(receipt.state.status).toBe("failed");
			const originalFile = manager.getSessionFile();
			const cancelled = receipt.written.catch(error => error);
			publish.mockRejectedValueOnce(new Error("Successor materialization failed"));
			// newSession has replaced the retained journal before its materialization fails.
			await expect(manager.newSession()).rejects.toThrow("Successor materialization failed");
			expect(manager.getSessionFile()).not.toBe(originalFile);
			expect(manager.getEntries().some(entry => entry.id === receipt.entryId)).toBe(false);
			const publications = publish.mock.calls.length;
			await advanceRecoveryClock(250);
			expect(await cancelled).toBeInstanceOf(StartupMessageCancelledError);
			expect(receipt.state.status).toBe("cancelled");
			expect(session.isStartupMessageBarrierOpen).toBe(false);
			await advanceRecoveryClock(60_000);
			expect(recover).not.toHaveBeenCalled();
			expect(publish).toHaveBeenCalledTimes(publications);
		} finally {
			vi.useRealTimers();
			recover.mockRestore();
			await manager.recoverPersistenceFromCurrentState();
		}
	});

	test("IRC delivery after startup barrier cancellation settles idle without starting a turn", async () => {
		const { session, manager, recover, publish, mock } = await startupReplacementFixture();
		vi.useFakeTimers();
		try {
			const receipt = await session.sendStartupMessage(payload);
			await advanceRecoveryClock(0);
			expect(receipt.state.status).toBe("failed");
			const cancelled = receipt.written.catch(error => error);
			publish.mockRejectedValueOnce(new Error("Successor materialization failed"));
			await expect(manager.newSession()).rejects.toThrow("Successor materialization failed");
			await advanceRecoveryClock(250);
			expect(await cancelled).toBeInstanceOf(StartupMessageCancelledError);
			expect(receipt.state.status).toBe("cancelled");
			vi.useRealTimers();

			await session.deliverIrcMessage({
				id: "cancelled-startup-irc",
				from: "ProbePeer",
				to: "Main",
				body: "IRC retained after startup cancellation",
				ts: Date.now(),
			});
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(0);
			expect(session.isStartupMessageBarrierOpen).toBe(false);
		} finally {
			vi.useRealTimers();
			recover.mockRestore();
			await manager.recoverPersistenceFromCurrentState();
		}
	});

	test("a temporary journal replacement waits for rollback and recovers the original retained object", async () => {
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(harness.cwd, path.join(harness.cwd, "rollback-sessions"), storage);
		vi.spyOn(storage, "writeLinesSync").mockImplementationOnce(() => {
			throw new Error("Initial startup write failed");
		});
		const replacement = Promise.withResolvers<void>();
		const barrier = new StartupMessageBarrier(manager, () => replacement.promise);
		const recover = vi.spyOn(manager, "recoverPersistenceFromCurrentState");
		vi.useFakeTimers();
		try {
			const { id, write } = manager.appendCustomMessageEntryWithWrite("startup.rollback", "retained context", false);
			const receipt = barrier.retain(id, write);
			const snapshot = manager.captureState();
			await manager.newSession({ drop: true });
			expect(write.isRetained).toBe(false);
			await advanceRecoveryClock(250);
			expect(receipt.state.status).toBe("failed");
			expect(recover).not.toHaveBeenCalled();
			manager.restoreState(snapshot);
			expect(write.isRetained).toBe(true);
			replacement.resolve();
			const written = await receipt.written;
			expect(written.entryId).toBe(id);
			expect(written.sessionFile).toBe(snapshot.sessionFile!);
			expect(recover).toHaveBeenCalledTimes(1);
			expect(barrier.isOpen).toBe(true);
			const entries = parseJsonlLenient<SessionEntry>(await Bun.file(written.sessionFile).text());
			expect(entries.filter(entry => entry.id === id)).toHaveLength(1);
		} finally {
			replacement.resolve();
			barrier.cancel("test disposed");
			vi.useRealTimers();
			await manager.close();
		}
	});
});
