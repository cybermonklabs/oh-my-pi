/**
 * A transcript clear (`/new`) while a history replay is still building must stop that replay: none of
 * the old session's blocks may reach the new transcript, blocks drawn after the clear stay, and the
 * stopped replay restores none of the old session's live tool cards.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { transcriptText } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode transcript replay cut short by /new", () => {
	const h = useModeHarness();

	/** The old session on screen: a prompt and a reply whose link resolution a test can hold. */
	async function showOldSession(): Promise<void> {
		h.session.sessionManager.appendMessage({ role: "user", content: "OLD-PROMPT", timestamp: 1 });
		h.session.sessionManager.appendMessage(createAssistantMessage("See [doc](https://example.test/doc) OLD-REPLY"));
		await h.mode.init();
		await h.mode.renderInitialMessages();
		expect(transcriptText(h.mode.shell)).toContain("OLD-REPLY");
	}

	/** Hold the next replay once it has built its replacement off-screen; `proceed` lets it go on. */
	function holdAfterBuild() {
		const held = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const build = h.mode.renderSessionContextIncrementally.bind(h.mode);
		vi.spyOn(h.mode, "renderSessionContextIncrementally").mockImplementationOnce(async (context, options) => {
			await build(context, options);
			held.resolve();
			await proceed.promise;
		});
		return { held: held.promise, proceed };
	}

	/** What the new session's transcript shows once the cut-short replay has ended. */
	function newTranscript() {
		const text = transcriptText(h.mode.shell);
		return {
			old: text.match(/OLD-(?:PROMPT|REPLY)/g)?.length ?? 0,
			status: text.includes("New session started"),
			liveDisplay: h.mode.initialChatRendered,
		};
	}
	const clean = { old: 0, status: true, liveDisplay: true };

	/** Whether `content`, sent while the session is idle as an extension sends it, comes on screen and stays there. */
	async function showsMessage(content: string): Promise<boolean> {
		await h.session.sendCustomMessage({ customType: "idle-notice", content, display: true });
		await h.term.waitFor(screen => screen.some(row => row.includes(content)));
		await h.term.settle();
		return h.term.screen().some(row => row.includes(content));
	}

	it("draws no old block and keeps the status line when /new cuts a replay held at link resolution", async () => {
		await showOldSession();
		const held = Promise.withResolvers<void>();
		const links = Promise.withResolvers<ReadonlyMap<string, string>>();
		vi.spyOn(h.mode, "resolveAssistantMessageLinkHrefs").mockImplementation(() => {
			held.resolve();
			return links.promise;
		});
		const replay = h.mode.renderInitialMessages({ clearTerminalHistory: true });
		await held.promise;

		await h.mode.handleClearCommand();
		links.resolve(new Map());
		await replay;

		expect(newTranscript()).toEqual(clean);
		expect(await showsMessage("IDLE-NOTICE")).toBe(true);
	});

	it("draws no old block and keeps the status line when /new cuts a replay that built its replacement", async () => {
		await showOldSession();
		const { held, proceed } = holdAfterBuild();
		const replay = h.mode.renderInitialMessages({ clearTerminalHistory: true });
		await held;

		await h.mode.handleClearCommand();
		proceed.resolve();
		await replay;

		expect(newTranscript()).toEqual(clean);
		expect(await showsMessage("NEW-TURN")).toBe(true);
		expect(newTranscript()).toEqual(clean);
	});

	it("draws no old block when a transcript reset lands between the chunks of a long replay", async () => {
		for (let index = 0; index < 100; index++) {
			h.session.sessionManager.appendMessage({ role: "user", content: `OLD-PROMPT ${index}`, timestamp: index });
		}
		await h.mode.init();
		const build = h.mode.renderSessionContextIncrementally.bind(h.mode);
		let boundaries = 0;
		vi.spyOn(h.mode, "renderSessionContextIncrementally").mockImplementationOnce((context, options) =>
			build(context, options, () => {
				if (boundaries++ === 0) {
					h.session.sessionManager.appendResetBoundary();
					h.mode.replaceResetDisplay();
				}
			}),
		);

		await h.mode.renderInitialMessages({ clearTerminalHistory: true });

		const { old, liveDisplay } = newTranscript();
		expect({ reset: boundaries > 0, old, liveDisplay }).toEqual({ reset: true, old: 0, liveDisplay: true });
	});

	it("restores no old live tool card into the new session when the cut-short replay then fails", async () => {
		// A task call that returned while its job still runs: every replay parks its card for the job's frames.
		const args = { tasks: [{ name: "Bg", agent: "task", task: "background work" }] };
		const call: AssistantMessage = {
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: "task-bg", name: "task", arguments: args }],
			stopReason: "toolUse",
		};
		const spawned: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "task-bg",
			toolName: "task",
			content: [{ type: "text", text: "Spawned agent `Bg`..." }],
			details: { async: { state: "running", jobId: "job-bg", type: "task" } },
			isError: false,
			timestamp: 2,
		};
		h.session.sessionManager.appendMessage({ role: "user", content: "OLD-PROMPT", timestamp: 1 });
		h.session.sessionManager.appendMessage(call);
		h.session.sessionManager.appendMessage(spawned);
		vi.spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue({
			running: [{ id: "job-bg", type: "task", status: "running", label: "Bg", startTime: Date.now() }],
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		} as never);
		await h.mode.init();
		await h.mode.renderInitialMessages();
		expect(h.mode.pendingTools.has("task-bg")).toBe(true);
		const { held, proceed } = holdAfterBuild();
		const replay = h.mode.renderInitialMessages({ clearTerminalHistory: true });
		await held;

		await h.mode.handleClearCommand();
		proceed.reject(new Error("replay failed"));
		await expect(replay).rejects.toThrow("replay failed");

		expect({ ...newTranscript(), parked: h.mode.pendingTools.has("task-bg") }).toEqual({ ...clean, parked: false });
	});
});
