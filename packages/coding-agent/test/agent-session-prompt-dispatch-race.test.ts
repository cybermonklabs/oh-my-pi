/**
 * Concurrent `prompt()` calls must serialize instead of racing dispatch: both callers can pass the
 * top-of-prompt `isStreaming` check while image normalization / preflight suspend, so the post-await
 * re-check queues the loser as a steer. Prompts dropped by a transition or abort during setup report it.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { RpcPromptResults, reportPromptResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import {
	type AgentSession,
	PromptDroppedError,
	SessionBusyError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	holdApiKey,
	onDispose,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";
import { assistantMsg, userMsg } from "./utilities";

const responses = [{ content: ["First done"] }, { content: ["Second done"] }, { content: ["Third done"] }];
const create = (sessionManager?: TestSessionOptions["sessionManager"]) =>
	createTestSession({ responses, sessionManager });

/** Settle `promise` to its rejection reason, or undefined. */
const rejection = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) => error,
	);

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
});

describe("AgentSession concurrent prompt dispatch", () => {
	it.each(["navigateTree", "branch", "fork", "branchFromBtw"] as const)(
		"drops an admitted custom prompt when %s replaces its branch before dispatch",
		async transition => {
			const manager = SessionManager.create(harnessDir().path(), harnessDir().path());
			const retained = manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
			const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
			const { session, modelRegistry } = create(manager);
			const gate = holdApiKey(modelRegistry);
			const releaseFlush = Promise.withResolvers<void>();
			let btwBranch: Promise<{ cancelled: boolean }> | undefined;
			if (transition === "branchFromBtw") {
				// /btw checks idle before flushing; a prompt admitted during that await is dropped by the commit.
				const reachedFlush = Promise.withResolvers<void>();
				const flush = manager.flush.bind(manager);
				vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
					reachedFlush.resolve();
					await releaseFlush.promise;
					await flush();
				});
				btwBranch = session.branchFromBtw(
					"Side question",
					assistantMsg("Side answer"),
					abandoned,
					manager.getSessionId(),
				);
				await reachedFlush.promise;
			}
			const pending = session.promptCustomMessage({
				customType: "collab-prompt",
				content: "Admitted on the abandoned branch",
				display: true,
				attribution: "user",
			});
			try {
				await gate.reached;
				if (transition === "fork") {
					expect(await session.fork()).toBe(true);
				} else if (transition === "branchFromBtw") {
					releaseFlush.resolve();
					expect((await btwBranch)?.cancelled).toBe(false);
				} else {
					expect((await session[transition](abandoned)).cancelled).toBe(false);
					// branch also records an activation marker in the new file, so check the path, not the leaf.
					const live = manager.getBranch().map(entry => entry.id);
					expect(live).toContain(retained);
					expect(live).not.toContain(abandoned);
				}
			} finally {
				releaseFlush.resolve();
				gate.release();
			}
			expect(await pending).toBe(false);
			expect(manager.getEntries().some(e => e.type === "custom_message" && e.customType === "collab-prompt")).toBe(
				false,
			);
		},
	);

	it("preserves an admitted user prompt when a tree hook cancels before commit", async () => {
		const manager = SessionManager.inMemory();
		const target = manager.appendMessage({ role: "user", content: "Original", timestamp: 1 });
		const { session, modelRegistry } = await createExtensionSession(
			api => api.on("session_before_tree", async () => ({ cancel: true })),
			{ responses, sessionManager: manager },
		);
		const gate = holdApiKey(modelRegistry);
		const pending = session.prompt("Still belongs here");
		await gate.reached;
		expect((await session.navigateTree(target)).cancelled).toBe(true);
		expect(manager.getLeafId()).toBe(target);
		gate.release();
		await pending;
		expect(JSON.stringify(manager.getEntries())).toContain("Still belongs here");
	});

	it.each([
		["an entry fork", "followUp"],
		["an entry fork", "steer"],
		["a whole-session fork that requires idle", "followUp"],
		["a tree move that requires idle", "followUp"],
		["a tree move that requires idle", "steer"],
	] as const)(
		"refuses %s while a %s typed during its hook is still being prepared, and answers it where it was typed",
		async (move, mode) => {
			const typed = "Typed while the move waits, still being prepared.";
			const hookEntered = Promise.withResolvers<void>();
			const hookGate = Promise.withResolvers<void>();
			onDispose(() => hookGate.resolve());
			const hold = async () => {
				hookEntered.resolve();
				await hookGate.promise;
			};
			const { session, mock, sessionManager } = await createExtensionSession(
				api => {
					api.on("session_before_branch", hold);
					api.on("session_before_switch", hold);
					api.on("session_before_tree", hold);
				},
				{ sessionManager: "persisted", mock: { handler: () => ({ content: ["Done"] }) } },
			);
			sessionManager.appendMessage(userMsg("first prompt"));
			const first = sessionManager.appendMessage(assistantMsg("first reply"));
			sessionManager.appendMessage(userMsg("second prompt"));
			sessionManager.appendMessage(assistantMsg("second reply"));
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			await sessionManager.flush();
			const originalFile = session.sessionFile;
			const moving =
				move === "an entry fork"
					? session.fork(first)
					: move === "a whole-session fork that requires idle"
						? session.fork(undefined, { requireIdle: true })
						: session.navigateTree(first, { requireIdle: true });
			await hookEntered.promise;
			const preparing = Promise.withResolvers<void>();
			const prepared = Promise.withResolvers<void>();
			onDispose(() => prepared.resolve());
			vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
				preparing.resolve();
				await prepared.promise;
				return images;
			});
			const sending = session[mode](typed);
			await preparing.promise;
			hookGate.resolve();

			await expect(moving).rejects.toBeInstanceOf(SessionBusyError);
			expect(session.sessionFile).toBe(originalFile);
			prepared.resolve();
			await sending;
			await session.waitForIdle();
			const answered = mock.calls
				.map(call => JSON.stringify(call.context.messages))
				.filter(context => context.includes(typed));
			expect(answered.map(context => context.includes("second prompt"))).toEqual([true]);
		},
	);

	it("rewinds past a follow-up still being prepared that the rewind's stop dropped, and hands it back", async () => {
		const typed = "Typed before the rewind, still being prepared.";
		const { session, mock } = createTestSession({ responses, sessionManager: "persisted" });
		const manager = session.sessionManager;
		manager.appendMessage(userMsg("first prompt"));
		const first = manager.appendMessage(assistantMsg("first reply"));
		manager.appendMessage(userMsg("second prompt"));
		manager.appendMessage(assistantMsg("second reply"));
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		await manager.flush();
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		onDispose(() => prepared.resolve());
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
			preparing.resolve();
			await prepared.promise;
			return images;
		});
		const sending = session.followUp(typed);
		await preparing.promise;

		expect(await session.abortForRewind()).toBe(false);
		expect((await session.navigateTree(first, { requireIdle: true })).cancelled).toBe(false);
		expect(manager.getLeafId()).toBe(first);
		prepared.resolve();
		await sending;
		await session.waitForIdle();
		expect(dropped).toEqual([typed]);
		expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(typed))).toBe(false);
	});

	it("queues a prompt that loses the pre-dispatch race instead of racing a second turn", async () => {
		const { session } = create();
		// Neither call is awaited before the other starts: both pass the top-of-prompt isStreaming check.
		const first = session.prompt("initial CLI prompt", { streamingBehavior: "steer" });
		const second = session.prompt("typed during preflight", { streamingBehavior: "steer" });
		await expect(Promise.all([first, second])).resolves.toEqual([true, true]);

		const users = session.messages.filter(message => message.role === "user");
		const indexOf = (text: string) => users.findIndex(message => JSON.stringify(message.content).includes(text));
		const firstIndex = indexOf("initial CLI prompt");
		const secondIndex = indexOf("typed during preflight");
		expect(firstIndex).toBeGreaterThanOrEqual(0);
		expect(firstIndex).toBeLessThan(secondIndex);
		// The loser steers into the first turn rather than running as a detached second turn.
		expect(users[secondIndex]?.steering).toBe(true);
	});

	/** Lets a tree navigation drop the prompt `start` begins while preflight awaits the API key. */
	async function dropPromptByTransition(start: (session: AgentSession) => void) {
		const manager = SessionManager.inMemory();
		const retained = manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
		manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
		const harness = create(manager);
		const gate = holdApiKey(harness.modelRegistry);
		start(harness.session);
		await gate.reached;
		expect((await harness.session.navigateTree(retained)).cancelled).toBe(false);
		gate.release();
		return harness.session;
	}

	it("reports a transition-dropped RPC prompt as aborted, not as a completed local command", async () => {
		const frames: RpcPromptResultFrame[] = [];
		const settled = Promise.withResolvers<void>();
		await dropPromptByTransition(session => {
			const results = new RpcPromptResults(session, frame => {
				frames.push(frame);
				settled.resolve();
			});
			reportPromptResult({
				ticket: results.begin("req_dropped"),
				prompt: session.prompt("dropped by transition"),
				results,
				onError: () => {},
			});
		});
		await settled.promise;
		expect(frames).toEqual([expect.objectContaining({ id: "req_dropped", agentInvoked: true, status: "aborted" })]);
	});

	it("rejects a transition-dropped headless prompt when throwOnDrop is set", async () => {
		let outcome: Promise<unknown> = Promise.resolve();
		const session = await dropPromptByTransition(s => {
			outcome = rejection(s.prompt("dropped", { attribution: "agent", synthetic: true, throwOnDrop: true }));
		});
		expect(await outcome).toBeInstanceOf(PromptDroppedError);
		expect(session.messages.some(message => message.role === "assistant")).toBe(false);
	});

	it("returns a rejection to an extension whose idle user message is aborted during setup", async () => {
		let send: ExtensionAPI["sendUserMessage"] | undefined;
		const { session, sessionManager, modelRegistry } = await createExtensionSession(
			api => {
				send = api.sendUserMessage.bind(api);
			},
			{ responses },
		);
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		const gate = holdApiKey(modelRegistry);
		const outcome = rejection(send!("dropped extension message"));
		await gate.reached;
		await session.abort();
		gate.release();
		expect(await outcome).toBeInstanceOf(PromptDroppedError);
		expect(sessionManager.getEntries().some(e => e.type === "message" && e.message.role === "user")).toBe(false);
	});

	it("rejects an idle user message when abort wins image normalization", async () => {
		const { session, sessionManager } = create();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			reached.resolve();
			await release.promise;
			return images;
		});
		const outcome = rejection(session.sendUserMessage("aborted before dispatch"));
		await reached.promise;
		await session.abort();
		release.resolve();
		expect(await outcome).toBeInstanceOf(PromptDroppedError);
		expect(sessionManager.getEntries().filter(entry => entry.type === "message")).toEqual([]);
	});

	it("sends a slash-prefixed prompt to the agent without running its command when commands are disabled", async () => {
		let commandRuns = 0;
		const { session } = await createExtensionSession(
			api =>
				api.registerCommand("deploy", {
					handler: async () => {
						commandRuns++;
					},
				}),
			{ responses },
		);
		expect(await session.prompt("/deploy staging", { attribution: "agent", runCommands: false })).toBe(true);
		await session.waitForIdle();
		expect(commandRuns).toBe(0);
		expect(session.messages.some(message => message.role === "assistant")).toBe(true);

		expect(await session.prompt("/deploy staging")).toBe(false);
		expect(commandRuns).toBe(1);
	});
});
