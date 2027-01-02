/**
 * Input queued while the main session compacts is sent when a compaction in view ends. The event
 * link of that end starts the send and does not wait for it: a queued command that leaves a
 * focused subagent view queues the rebuild of the main view on the same event chain.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { transcriptText } from "../helpers/mode-terminal";
import { createModeHarness, type ModeHarness, type ModeHarnessOptions } from "../helpers/tcodingagen19";
import { sessionEvents } from "../helpers/ucodingagen14";

/** A cancelled automatic compaction: its end changes nothing but sends what waited for it. */
const END = (willRetry = false): AgentSessionEvent => ({
	type: "auto_compaction_end",
	action: "context-full",
	result: undefined,
	aborted: true,
	willRetry,
});

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
	AgentRegistry.resetGlobalForTests();
	for (const dispose of disposals.splice(0).reverse()) await dispose();
});

async function harness(options: ModeHarnessOptions = {}): Promise<ModeHarness> {
	const h = await createModeHarness({
		startTerminal: true,
		terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
		...options,
	});
	disposals.push(() => h.dispose());
	return h;
}

/** A model that answers every request at once. */
function answering(): ModeHarnessOptions {
	const model = createMockModel({ handler: () => ({ content: ["Done."] }) });
	return {
		agent: { streamFn: model.stream, getApiKey: () => "test-key" },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
	};
}

/** An extension whose commands the test names and writes. */
async function extensionWith(commands: Record<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>) {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		pi => {
			for (const [name, handler] of Object.entries(commands)) {
				pi.registerCommand(name, { description: name, handler });
			}
		},
		process.cwd(),
		new EventBus(),
		runtime,
		"queue-test",
	);
	return {
		session: ({ dir, sessionManager, modelRegistry }) => ({
			extensionRunner: new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry),
		}),
	} satisfies ModeHarnessOptions;
}

/** The promises of the sends that the compaction ends start; nothing in the mode waits for them. */
function trackFlushes(h: ModeHarness): Promise<void>[] {
	const flushes: Promise<void>[] = [];
	const flush = h.mode.flushCompactionQueue.bind(h.mode);
	h.mode.flushCompactionQueue = options => {
		const pending = flush(options);
		flushes.push(pending);
		return pending;
	};
	return flushes;
}

/** Wait until every event link queued so far has run. */
const drained = (h: ModeHarness) => h.mode.eventController.runSerialized(async () => {});

/** Emit events as the main session does, to every listener of it; call before `init` subscribes. */
function mainEvents(h: ModeHarness) {
	const injected = sessionEvents();
	const subscribe = h.session.subscribe.bind(h.session);
	h.session.subscribe = listener => {
		const real = subscribe(listener);
		const extra = injected.subscribe(listener);
		return () => {
			real();
			extra();
		};
	};
	return injected;
}

/** Wait for the links of main's compaction end: with another view open, the one that sends is queued a microtask after it. */
async function afterMainEnd(h: ModeHarness): Promise<void> {
	await Promise.resolve();
	await drained(h);
}

/** A real subagent session in view, with one line of its own history; the test emits its events. */
async function focusWorker(h: ModeHarness) {
	const events = sessionEvents();
	const workerManager = SessionManager.inMemory(h.dir);
	workerManager.appendMessage({ role: "user", content: "WORKER_HISTORY", timestamp: Date.now() });
	const worker = new AgentSession({
		agent: new Agent({ initialState: { model: h.model, systemPrompt: ["Worker"], tools: [], messages: [] } }),
		sessionManager: workerManager,
		settings: Settings.isolated(),
		modelRegistry: h.modelRegistry,
	});
	worker.subscribe = events.subscribe;
	disposals.push(() => worker.dispose());
	AgentRegistry.global().register({
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: worker,
		status: "running",
	});
	await h.mode.focusAgentSession("Worker");
	expect(h.mode.viewSession).toBe(worker);
	expect(transcriptText(h.mode.shell)).toContain("WORKER_HISTORY");
	return events;
}

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return [message.content.map(part => (part.type === "text" ? part.text : "")).join("")];
	});
}

describe("a command queued during compaction that opens another session", () => {
	const commands = [
		["/resume", "resume"],
		["an extension's session switch", "switch"],
		["/new", "new"],
	] as const;
	for (const focused of [true, false]) {
		for (const [name, command] of commands) {
			it(`${focused ? "leaves a focused subagent view" : "runs in the main view"} for ${name}, and the main view shows the session it opened`, async () => {
				let otherPath = "";
				const h = await harness({
					...answering(),
					...(await extensionWith({
						"open-other": async (_args, ctx) => {
							await ctx.switchSession(otherPath);
						},
					})),
				});
				const other = SessionManager.create(h.dir, h.dir);
				other.appendMessage({ role: "user", content: "OTHER_HISTORY", timestamp: Date.now() });
				await other.ensureOnDisk();
				const otherId = other.getSessionId();
				otherPath = other.getSessionFile()!;
				await other.close();
				const main = mainEvents(h);
				await h.mode.init({ suppressWelcomeIntro: true });
				// Main's own conversation is on the screen; the session the command opens replaces it.
				await h.session.prompt("MAIN_HISTORY");
				await drained(h);
				await h.term.waitFor(() => transcriptText(h.mode.shell).includes("MAIN_HISTORY"));
				const before = h.session.sessionId;
				if (focused) await focusWorker(h);
				const flushes = trackFlushes(h);

				const text = command === "resume" ? `/resume ${otherId}` : command === "switch" ? "/open-other" : "/new";
				h.mode.queueCompactionMessage(text, "followUp");
				// Main's compaction ends, through every listener of main, whatever view is open.
				main.emit(END());
				// Before the fix, the link that sent waited for the command, which waited for a rebuild
				// queued behind that link: neither settles, and the test's timeout reports it.
				await afterMainEnd(h);
				expect(flushes).toHaveLength(1);
				await flushes[0];
				await drained(h);

				expect(h.mode.viewSession).toBe(h.session);
				const screen = transcriptText(h.mode.shell);
				expect(screen).not.toContain("WORKER_HISTORY");
				expect(screen).not.toContain("MAIN_HISTORY");
				if (command === "new") {
					expect(h.session.sessionId).not.toBe(before);
				} else {
					expect(h.session.sessionId).toBe(otherId);
					expect(screen).toContain("OTHER_HISTORY");
				}
			});
		}
	}
});

describe("the send of the messages queued during compaction", () => {
	it("sends queued input before the automatic compaction repaint finishes", async () => {
		const h = await harness(answering());
		await h.mode.init({ suppressWelcomeIntro: true });
		const started = Promise.withResolvers<void>();
		const repaint = Promise.withResolvers<void>();
		vi.spyOn(h.mode, "rebuildChatFromMessages").mockImplementation(() => {
			started.resolve();
			return repaint.promise;
		});
		const flushes = trackFlushes(h);
		h.mode.queueCompactionMessage("QUEUED_MAIN", "followUp");
		const ended = h.mode.eventController.dispatchSessionEvent({
			type: "auto_compaction_end",
			action: "context-full",
			result: { summary: "", firstKeptEntryId: "", tokensBefore: 0 },
			aborted: false,
			willRetry: false,
		});
		try {
			await started.promise;
			expect(flushes).toHaveLength(1);
			await flushes[0];
			await h.term.waitFor(() => userTexts(h.session.messages).includes("QUEUED_MAIN"));
			expect(userTexts(h.session.messages)).toEqual(["QUEUED_MAIN"]);
		} finally {
			repaint.resolve();
			await ended;
		}
	});

	it("sends two queued messages and one typed right after the compaction's end in that order", async () => {
		const h = await harness(answering());
		await h.mode.init({ suppressWelcomeIntro: true });
		h.mode.queueCompactionMessage("QUEUED_ONE", "followUp");
		h.mode.queueCompactionMessage("QUEUED_TWO", "followUp");
		await h.mode.eventController.dispatchSessionEvent(END());
		// The person types the moment the compaction's link has run; the send it started may still run.
		h.term.type("TYPED_THREE");
		h.term.press("ctrl+q");
		await h.term.waitFor(() => userTexts(h.session.messages).length === 3 && !h.session.isStreaming);
		expect(userTexts(h.session.messages)).toEqual(["QUEUED_ONE", "QUEUED_TWO", "TYPED_THREE"]);
		expect(h.mode.compactionQueuedMessages).toEqual([]);
	});

	it("sends what a later compaction end found queued after what an older send still delivers", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await harness({
			...answering(),
			...(await extensionWith({
				"hold-queue": async () => {
					entered.resolve();
					await release.promise;
				},
			})),
		});
		const main = mainEvents(h);
		await h.mode.init({ suppressWelcomeIntro: true });
		const flushes = trackFlushes(h);
		h.mode.queueCompactionMessage("/hold-queue", "followUp");
		h.mode.queueCompactionMessage("QUEUED_OLD", "followUp");
		main.emit(END());
		await entered.promise;
		h.mode.queueCompactionMessage("QUEUED_NEW", "followUp");
		main.emit(END());
		await drained(h);
		// A second send that did not wait for the first has sent its message by the time its turn settles.
		if (flushes.length === 2) {
			await h.term.waitFor(() => userTexts(h.session.messages).includes("QUEUED_NEW") && !h.session.isStreaming);
		}
		release.resolve();
		await h.term.waitFor(() => userTexts(h.session.messages).length === 2 && !h.session.isStreaming);
		expect(userTexts(h.session.messages)).toEqual(["QUEUED_OLD", "QUEUED_NEW"]);
	});

	it("leaves what a send held up by an older one finds queued to a compaction that runs by then", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await harness({
			...answering(),
			...(await extensionWith({
				"hold-queue": async () => {
					entered.resolve();
					await release.promise;
				},
			})),
		});
		const main = mainEvents(h);
		let compacting = false;
		Object.defineProperty(h.session, "isCompacting", { configurable: true, get: () => compacting });
		await h.mode.init({ suppressWelcomeIntro: true });
		const flushes = trackFlushes(h);
		h.mode.queueCompactionMessage("/hold-queue", "followUp");
		main.emit(END());
		await entered.promise;
		// A second compaction ends, set to retry, while the command holds the first send; a third starts.
		h.mode.queueCompactionMessage("QUEUED_SECOND", "followUp");
		main.emit(END(true));
		await drained(h);
		compacting = true;
		h.mode.queueCompactionMessage("QUEUED_THIRD", "followUp");
		release.resolve();
		await flushes[0];
		// Every callback the first send's end set off has run.
		await new Promise(resolve => setImmediate(resolve));
		expect(flushes).toHaveLength(1);
		expect(h.mode.compactionQueuedMessages.map(message => message.text)).toEqual(["QUEUED_SECOND", "QUEUED_THIRD"]);
		compacting = false;
		main.emit(END());
		await h.term.waitFor(() => userTexts(h.session.messages).length === 2 && !h.session.isStreaming);
		expect(userTexts(h.session.messages)).toEqual(["QUEUED_SECOND", "QUEUED_THIRD"]);
	});

	it("does not hold a send of the next conversation behind one of the conversation left", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await harness({
			...answering(),
			...(await extensionWith({
				"hold-queue": async () => {
					entered.resolve();
					await release.promise;
				},
			})),
		});
		const main = mainEvents(h);
		await h.mode.init({ suppressWelcomeIntro: true });
		h.mode.queueCompactionMessage("/hold-queue", "followUp");
		main.emit(END());
		await entered.promise;
		const original = h.session.sessionId;
		try {
			await h.mode.handleNewCommand();
			expect(h.session.sessionId).not.toBe(original);
			h.mode.queueCompactionMessage("QUEUED_NEW_CONVERSATION", "followUp");
			main.emit(END());
			await h.term.waitFor(
				() => userTexts(h.session.messages).includes("QUEUED_NEW_CONVERSATION") && !h.session.isStreaming,
			);
		} finally {
			release.resolve();
		}
	});

	it("puts a batch whose delivery fails back in the queue, in its order, and shows the error", async () => {
		const h = await harness();
		await h.mode.init({ suppressWelcomeIntro: true });
		const flushes = trackFlushes(h);
		vi.spyOn(h.session, "followUp").mockRejectedValue(new Error("DELIVERY_FAILED"));
		h.mode.queueCompactionMessage("QUEUED_FAILS_ONE", "followUp");
		h.mode.queueCompactionMessage("QUEUED_FAILS_TWO", "followUp");
		// A retry delivers every queued message through the session's queues.
		await h.mode.eventController.dispatchSessionEvent(END(true));
		expect(flushes).toHaveLength(1);
		await flushes[0];
		expect(h.mode.compactionQueuedMessages.map(message => message.text)).toEqual([
			"QUEUED_FAILS_ONE",
			"QUEUED_FAILS_TWO",
		]);
		await h.term.waitFor(screen => screen.some(line => line.includes("DELIVERY_FAILED")));
	});

	it("keeps input queued while a failing send delivered, behind the batch it puts back", async () => {
		const h = await harness();
		await h.mode.init({ suppressWelcomeIntro: true });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(h.session, "followUp").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			throw new Error("DELIVERY_FAILED");
		});
		h.mode.queueCompactionMessage("QUEUED_OLD", "followUp");
		void h.mode.eventController.dispatchSessionEvent(END(true));
		await entered.promise;
		h.mode.queueCompactionMessage("QUEUED_NEW", "followUp");
		release.resolve();
		await h.term.waitFor(screen => screen.some(line => line.includes("DELIVERY_FAILED")));
		expect(h.mode.compactionQueuedMessages.map(message => message.text)).toEqual(["QUEUED_OLD", "QUEUED_NEW"]);
	});

	it("shows the error of a send that rejects after its link has run", async () => {
		const h = await harness();
		await h.mode.init({ suppressWelcomeIntro: true });
		const rejection = Promise.withResolvers<void>();
		h.mode.flushCompactionQueue = () => rejection.promise;
		void h.mode.eventController.dispatchSessionEvent(END());
		// The chain goes on while the send is pending.
		await drained(h);
		rejection.reject(new Error("SEND_REJECTED"));
		await h.term.waitFor(screen =>
			screen.some(line => line.includes("Failed to send queued messages: SEND_REJECTED")),
		);
	});
});

/** Main on a model that answers at once, the events of main's compaction in the test's hands. */
async function answeringMain() {
	const h = await harness(answering());
	const main = mainEvents(h);
	let compacting = false;
	Object.defineProperty(h.session, "isCompacting", { configurable: true, get: () => compacting });
	await h.mode.init({ suppressWelcomeIntro: true });
	// The person sends a follow-up while main compacts: it waits in the compaction queue.
	compacting = true;
	h.term.type("QUEUED_MAIN");
	h.term.press("ctrl+q");
	await h.term.waitFor(() => h.mode.compactionQueuedMessages.length === 1);
	const endCompaction = (willRetry = false) => {
		compacting = false;
		main.emit(END(willRetry));
	};
	/** Resolves once main has the queued message and its reply, or once the queue still holds it. */
	const sentOrStillQueued = () =>
		h.term.waitFor(
			() =>
				h.mode.compactionQueuedMessages.length > 0 ||
				(userTexts(h.session.messages).includes("QUEUED_MAIN") && !h.session.isStreaming),
		);
	return { h, main, endCompaction, sentOrStillQueued };
}

describe("input queued while main compacts, with a subagent view open", () => {
	it("is sent when main's compaction ends, before a message typed in main later", async () => {
		const { h, endCompaction, sentOrStillQueued } = await answeringMain();
		await focusWorker(h);
		const flushes = trackFlushes(h);
		endCompaction();
		await afterMainEnd(h);
		await Promise.all(flushes);
		await sentOrStillQueued();
		await h.mode.unfocusSession();
		h.term.type("TYPED_LATER");
		h.term.press("enter");
		await h.term.waitFor(() => userTexts(h.session.messages).includes("TYPED_LATER") && !h.session.isStreaming);
		expect(userTexts(h.session.messages)).toEqual(["QUEUED_MAIN", "TYPED_LATER"]);
		expect(h.mode.compactionQueuedMessages).toEqual([]);
	});

	for (const retry of [false, true]) {
		it(`waits for main's compaction end, not the subagent's, and goes with main's willRetry (${retry})`, async () => {
			const { h, endCompaction, sentOrStillQueued } = await answeringMain();
			const worker = await focusWorker(h);
			const prompt = vi.spyOn(h.session, "prompt");
			const followUp = vi.spyOn(h.session, "followUp");
			const flushes = trackFlushes(h);
			// The subagent ends its own compaction, with the other retry flag, while main still compacts.
			worker.emit(END(!retry));
			await drained(h);
			await Promise.all(flushes);
			expect(h.mode.compactionQueuedMessages.map(message => message.text)).toEqual(["QUEUED_MAIN"]);
			endCompaction(retry);
			await afterMainEnd(h);
			await Promise.all(flushes);
			// A retry hands the message to the session's queue for the retried turn; else it starts a turn.
			if (retry) {
				expect(followUp.mock.calls.map(call => call[0])).toEqual(["QUEUED_MAIN"]);
				return;
			}
			await sentOrStillQueued();
			expect(userTexts(h.session.messages)).toEqual(["QUEUED_MAIN"]);
			expect(prompt).toHaveBeenCalledWith("QUEUED_MAIN", expect.anything());
			expect(followUp).not.toHaveBeenCalled();
		});
	}

	it("is kept with its error shown when its send fails, and sent at main's next compaction end", async () => {
		const { h, main, endCompaction, sentOrStillQueued } = await answeringMain();
		await focusWorker(h);
		vi.spyOn(h.session, "prompt").mockRejectedValueOnce(new Error("SEND_FAILED"));
		endCompaction();
		await h.term.waitFor(
			screen => screen.some(line => line.includes("SEND_FAILED")) && h.mode.compactionQueuedMessages.length === 1,
		);
		expect(userTexts(h.session.messages)).toEqual([]);
		// The next chance: main compacts again and ends.
		main.emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		endCompaction();
		await afterMainEnd(h);
		await sentOrStillQueued();
		expect(userTexts(h.session.messages)).toEqual(["QUEUED_MAIN"]);
		expect(h.mode.compactionQueuedMessages).toEqual([]);
	});

	for (const command of ["/new", "/resume", "an extension's session switch"] as const) {
		it(`goes back to the editor, not into the session that ${command} opened before main's end was sent`, async () => {
			let otherPath = "";
			const h = await harness({
				...answering(),
				...(await extensionWith({
					"open-other": async (_args, ctx) => {
						await ctx.switchSession(otherPath);
					},
				})),
			});
			const other = SessionManager.create(h.dir, h.dir);
			other.appendMessage({ role: "user", content: "OTHER_HISTORY", timestamp: Date.now() });
			await other.ensureOnDisk();
			otherPath = other.getSessionFile()!;
			await other.close();
			const main = mainEvents(h);
			await h.mode.init({ suppressWelcomeIntro: true });
			await focusWorker(h);
			const original = h.session.sessionId;
			const flushes = trackFlushes(h);
			// The chain is busy when main's compaction ends, and the command leaves main's conversation first.
			const release = Promise.withResolvers<void>();
			const busy = h.mode.eventController.runSerialized(() => release.promise);
			h.mode.queueCompactionMessage("OLD_DRAFT", "followUp");
			main.emit(END());
			const leaving =
				command === "/new"
					? h.mode.handleNewCommand()
					: command === "/resume"
						? h.mode.handleResumeSession(otherPath)
						: h.session.prompt("/open-other");
			try {
				await h.term.waitFor(() => h.session.sessionId !== original && h.mode.viewSession === h.session);
			} finally {
				release.resolve();
			}
			await Promise.all([leaving, busy]);
			await afterMainEnd(h);
			await Promise.all(flushes);
			// A send that went out has its message in the session by the time its turn settles.
			if (flushes.length > 0) {
				await h.term.waitFor(() => userTexts(h.session.messages).includes("OLD_DRAFT") && !h.session.isStreaming);
			}
			expect(userTexts(h.session.messages)).not.toContain("OLD_DRAFT");
			expect(h.mode.composer.text()).toContain("OLD_DRAFT");
		});
	}

	it("is sent, and the failure logged, when an update waiting to be drawn in the link that sends it fails", async () => {
		const h = await harness(answering());
		const main = mainEvents(h);
		await h.mode.init({ suppressWelcomeIntro: true });
		await focusWorker(h);
		const controller = h.mode.eventController;
		const handle = controller.handleEvent.bind(controller);
		vi.spyOn(controller, "handleEvent").mockImplementation(async event => {
			if (event.type === "message_update") throw new Error("RENDER_FAILED");
			await handle(event);
		});
		const warn = vi.spyOn(logger, "warn");
		h.mode.queueCompactionMessage("QUEUED_MAIN", "followUp");
		// A coalesced update waits to be drawn at the start of the next link, and drawing it throws.
		const message = createAssistantMessage("PARTIAL");
		void controller.dispatchSessionEvent({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "start", partial: message },
		});
		main.emit(END());
		await afterMainEnd(h);
		await h.term.waitFor(() => userTexts(h.session.messages).includes("QUEUED_MAIN") && !h.session.isStreaming);
		expect(h.mode.compactionQueuedMessages).toEqual([]);
		expect(warn).toHaveBeenCalledWith("Message update flush rejected", { error: "RENDER_FAILED" });
	});
});

it("with main in view, takes the queued input in the link of main's compaction end, before the next link", async () => {
	const { h, endCompaction } = await answeringMain();
	endCompaction();
	let leftForNextLink = -1;
	await h.mode.eventController.runSerialized(async () => {
		leftForNextLink = h.mode.compactionQueuedMessages.length;
	});
	expect(leftForNextLink).toBe(0);
	await h.term.waitFor(() => userTexts(h.session.messages).includes("QUEUED_MAIN") && !h.session.isStreaming);
});

for (const path of ["main's listeners", "a collab guest's mirror"] as const) {
	it(`with main in view, sends the input queued during a handoff after the handoff redraws the chat, through ${path}`, async () => {
		const h = await harness(answering());
		const main = mainEvents(h);
		await h.mode.init({ suppressWelcomeIntro: true });
		const order: string[] = [];
		const redraw = h.mode.rebuildChatFromMessages.bind(h.mode);
		h.mode.rebuildChatFromMessages = (...args) => {
			order.push("redraw");
			return redraw(...args);
		};
		const send = h.mode.flushCompactionQueue.bind(h.mode);
		h.mode.flushCompactionQueue = options => {
			order.push("send");
			return send(options);
		};
		h.mode.queueCompactionMessage("QUEUED_MAIN", "followUp");
		const end: AgentSessionEvent = {
			type: "auto_compaction_end",
			action: "handoff",
			result: { summary: "HANDOFF_DOCUMENT", firstKeptEntryId: "entry-1", tokensBefore: 100_000 },
			aborted: false,
			willRetry: false,
		};
		if (path === "main's listeners") main.emit(end);
		else void h.mode.eventController.dispatchMainEvent(end);
		await afterMainEnd(h);
		expect(order).toEqual(["redraw", "send"]);
		await h.term.waitFor(() => userTexts(h.session.messages).includes("QUEUED_MAIN") && !h.session.isStreaming);
	});
}
