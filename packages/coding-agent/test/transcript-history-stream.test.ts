import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import {
	cfgExtensionAssistantTextRenderers,
	cfgExtensionTranscriptPresenters,
} from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { entryRepresentation } from "@oh-my-pi/pi-coding-agent/session/entry-ownership";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ImageProtocol, setTerminalImageProtocol, TERMINAL } from "@oh-my-pi/pi-tui";
import { UserMessageComponent } from "@oh-my-pi/pi-tui/chat/user-message";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { getKittyGraphics, setKittyGraphics } from "@oh-my-pi/pi-tui/kitty-graphics";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { setNativeRendering } from "@oh-my-pi/pi-tui/native/state";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { SlowOutputTerminal } from "../../tui/test/helpers/slow-output-terminal";
import { withoutTerminalMultiplexer } from "../../tui/test/helpers/terminal-multiplexer";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

/** A 1x1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

describe("full transcript history replay", () => {
	beforeAll(() => initTheme());
	afterEach(() => {
		resetSettingsForTest();
		vi.restoreAllMocks();
	});
	// The same clears and image sequences inside a multiplexer as in CI.
	withoutTerminalMultiplexer();

	it("writes old messages to scrollback without retaining their display components", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		for (let index = 0; index < 90; index++) test.sessionManager.appendMessage(userMsg(`HISTORY-${index}`));
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("LIVE-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const composer = new Composer({ terminal });
		const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() =>
				terminal.getScrollBuffer().some(row => Bun.stripANSI(row).includes("HISTORY-89")),
			);
			const retained = Bun.stripANSI(mode.chatContainer.render(100).join("\n"));
			expect(retained).toContain("LIVE-TAIL");
			expect(retained).not.toContain("HISTORY-0");
			const history = terminal.getScrollBuffer().map(Bun.stripANSI).join("\n");
			expect(history).toContain("HISTORY-0");
			expect(history).toContain("HISTORY-89");
			expect(history.indexOf("HISTORY-0")).toBeLessThan(history.indexOf("HISTORY-89"));
			let resets = 0;
			const unsubscribe = mode.ui.addPaintListener(paint => {
				if (paint.reset) resets++;
			});
			mode.rebuildChatFromMessages();
			const rebuilt = Bun.stripANSI(mode.chatContainer.render(100).join("\n"));
			expect(rebuilt).toContain("LIVE-TAIL");
			expect(rebuilt).not.toContain("HISTORY-0");
			await terminal.waitForRender(
				() => resets > 0 && terminal.getScrollBuffer().some(row => Bun.stripANSI(row).includes("HISTORY-89")),
			);
			const replayed = terminal.getScrollBuffer().map(Bun.stripANSI).join("\n");
			expect(replayed.match(/HISTORY-0\b/g)).toHaveLength(1);
			expect(replayed.match(/HISTORY-89\b/g)).toHaveLength(1);
			unsubscribe();
		} finally {
			mode.stop();
			await test.cleanup();
		}
	});

	it("replays only the newest stored turns past display.historyReplayMessages, and the debug transcript keeps all", async () => {
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			overrides: { "display.collapseCompacted": false, "display.historyReplayMessages": 20 },
		});
		const test = await createTestSession({ inMemory: true });
		for (let index = 0; index < 90; index++) {
			test.sessionManager.appendMessage(userMsg(`HISTORY-${index}`));
			test.sessionManager.appendMessage(assistantMsg(`REPLY-${index}`));
		}
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("LIVE-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const mode = new InteractiveMode(
			test.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			new Composer({ terminal }),
		);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		const status = vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		let dumpPath: string | undefined;
		const written = () => terminal.getScrollBuffer().map(Bun.stripANSI).join("\n");
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() => written().includes("REPLY-89"));
			// Twenty messages back from the tail is the prompt of turn 80: the replay opens there.
			expect(written()).toContain("HISTORY-80");
			expect(written()).not.toContain("HISTORY-79");
			expect(written()).not.toContain("REPLY-79");
			let resets = 0;
			const unsubscribe = mode.ui.addPaintListener(paint => {
				if (paint.reset) resets++;
			});
			mode.rebuildChatFromMessages();
			await terminal.waitForRender(() => resets > 0 && written().includes("REPLY-89"));
			expect(written().match(/HISTORY-80\b/g)).toHaveLength(1);
			expect(written()).not.toContain("HISTORY-79");
			unsubscribe();
			await mode.handleDebugTranscriptCommand();
			dumpPath = (status.mock.calls.at(-1)?.[0] ?? "").match(/^Debug transcript written to:\n(.+)$/)?.[1];
			if (!dumpPath) throw new Error("debug transcript path missing");
			const text = await Bun.file(dumpPath).text();
			expect(text).toContain("HISTORY-0");
			expect(text).toContain("LIVE-TAIL");
		} finally {
			mode.stop();
			await test.cleanup();
			if (dumpPath) await fs.unlink(dumpPath);
		}
	});

	it("finds where a capped replay opens without reading back the bodies of the agent notices it passes", async () => {
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			overrides: { "display.collapseCompacted": false, "display.historyReplayMessages": 20 },
		});
		const test = await createTestSession({ inMemory: true });
		test.sessionManager.appendMessage(userMsg("OLD-PROMPT"));
		// Forty agent notices in one turn, each body read back from the session store on access, as an older
		// entry's is: the cap falls among them, so the replay opens at the turn's prompt, twenty notices further back.
		const bodyReads: number[] = [];
		for (let index = 0; index < 40; index++) {
			test.sessionManager.appendCustomMessageEntry("example.notice", `NOTICE-${index}`, true);
			const entry = test.sessionManager.getEntries().at(-1)!;
			const content = "content" in entry ? entry.content : undefined;
			bodyReads.push(0);
			Object.defineProperty(entryRepresentation(entry), "content", {
				enumerable: true,
				get: () => {
					bodyReads[index]!++;
					return content;
				},
			});
		}
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("LIVE-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const mode = new InteractiveMode(
			test.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			new Composer({ terminal }),
		);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		const written = () => terminal.getScrollBuffer().map(Bun.stripANSI).join("\n");
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			bodyReads.fill(0);
			await mode.renderInitialMessages();
			await terminal.waitForRender(() => written().includes("NOTICE-39"));
			// The oldest notice, which the search passes, is read as often as the newest, which it never reaches.
			expect({ opens: written().includes("OLD-PROMPT"), oldest: bodyReads[0] }).toEqual({
				opens: true,
				oldest: bodyReads[39],
			});
		} finally {
			mode.stop();
			await test.cleanup();
		}
	});

	/**
	 * A session of `count` messages (after `history`) before a compaction, then `tail` and a last
	 * message, shown in interactive mode on a terminal whose output queue can back up. `journal`
	 * records entries before `history` (an idle custom message, say). `beforeInit` runs once the mode
	 * exists, before it initializes (to install an extension). `handoff()` is an external editor or a
	 * suspend whose settle drops what is still queued, then the return from it; it resolves once the
	 * transcript after the return has settled.
	 */
	async function slowTerminalSession(
		count: number,
		options: {
			journal?: (sessionManager: SessionManager) => void;
			history?: Message[];
			tail?: Message[];
			settings?: Record<string, unknown>;
			beforeInit?: (mode: InteractiveMode, agentSession: AgentSession, cwd: string) => void;
			/** The session's store, in place of a new one in memory. */
			sessionManager?: SessionManager;
			/** The job manager the session's background jobs run in. */
			asyncJobManager?: AsyncJobManagerApi;
		} = {},
	) {
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			overrides: { "display.collapseCompacted": false, ...options.settings },
		});
		const test = await createTestSession({
			...(options.sessionManager ? { sessionManager: options.sessionManager } : { inMemory: true }),
			asyncJobManager: options.asyncJobManager,
		});
		options.journal?.(test.sessionManager);
		for (const message of options.history ?? []) test.sessionManager.appendMessage(message);
		for (let index = 0; index < count; index++) test.sessionManager.appendMessage(userMsg(`QUEUED-${index}`));
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		for (const message of options.tail ?? []) test.sessionManager.appendMessage(message);
		test.sessionManager.appendMessage(userMsg("QUEUED-TAIL"));
		// Room for every row: the default 1,000-line history would evict the oldest.
		const terminal = new SlowOutputTerminal(100, 24, 20_000);
		const composer = new Composer({ terminal });
		const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		options.beforeInit?.(mode, test.session, test.tempDir);
		await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
		// Scrollback and screen, the transcript's rows only.
		const rows = (): string[] =>
			terminal
				.getScrollBuffer()
				.map(row => Bun.stripANSI(row).trim())
				.filter(row => /^QUEUED-(?:\d+|TAIL)$/.test(row));
		const until = async (condition: () => boolean): Promise<void> => {
			const deadline = Date.now() + 20_000;
			while (!condition() && Date.now() < deadline) await terminal.waitForRender(condition);
		};
		/** Returns what the stop delivered before the settle dropped the rest. */
		const handoff = async (): Promise<string> => {
			let resets = 0;
			const unsubscribe = mode.ui.addPaintListener(paint => {
				if (paint.reset) resets++;
			});
			try {
				const before = terminal.delivered.length;
				mode.ui.stop({ resuming: true });
				const settled = terminal.delivered.slice(before).join("");
				expect(terminal.discarded).toBeGreaterThan(0);
				mode.ui.start();
				mode.ui.requestRender(true);
				await until(() => resets > 0 && !composer.hasPendingHistoricalReplay() && rows().includes("QUEUED-TAIL"));
				await Bun.sleep(200);
				return settled;
			} finally {
				unsubscribe();
			}
		};
		return {
			terminal,
			composer,
			agentSession: test.session,
			mode,
			rows,
			until,
			handoff,
			/** The transcript written once, in order, oldest first. */
			expected: [...Array.from({ length: count }, (_, index) => `QUEUED-${index}`), "QUEUED-TAIL"],
			dispose: async (): Promise<void> => {
				mode.stop();
				await test.cleanup();
			},
		};
	}

	it("rebuilds a clean transcript when a handoff dropped history pages that normal frames sent", async () => {
		const session = await slowTerminalSession(400);
		try {
			// The terminal stops reading as the replay starts: its pages queue behind it.
			session.terminal.stall(0);
			await session.mode.renderInitialMessages();
			await session.until(() => session.terminal.queuedOutput.includes("QUEUED-399"));
			await session.handoff();
			expect(session.rows()).toEqual(session.expected);
		} finally {
			await session.dispose();
		}
	}, 60_000);

	it("rebuilds a clean transcript when the handoff settle delivered one page and dropped the next", async () => {
		const session = await slowTerminalSession(400);
		try {
			// The settle delivers the queued writes through the first page, then drops the rest.
			session.terminal.stall(/QUEUED-0(?!\d)/);
			await session.mode.renderInitialMessages();
			await session.until(() => session.terminal.queuedOutput.includes("QUEUED-399"));
			const settled = await session.handoff();
			expect([settled.includes("QUEUED-0"), settled.includes("QUEUED-399")]).toEqual([true, false]);
			expect(session.rows()).toEqual(session.expected);
		} finally {
			await session.dispose();
		}
	}, 60_000);

	it("rebuilds a clean transcript when a redraw replaced the replay before the dropped handoff", async () => {
		const session = await slowTerminalSession(400);
		const firstRows = (): number => session.terminal.queuedOutput.match(/QUEUED-0(?!\d)/g)?.length ?? 0;
		try {
			session.terminal.stall(0);
			await session.mode.renderInitialMessages();
			await session.until(() => firstRows() > 0);
			// A redraw starts the replay again; its first page queues behind the first replay's.
			session.mode.ui.requestRender(true, { clearScrollback: true });
			await session.until(() => firstRows() > 1);
			await session.handoff();
			expect(session.rows()).toEqual(session.expected);
		} finally {
			await session.dispose();
		}
	}, 60_000);

	it("rebuilds a clean transcript when the dropped output held a redraw's scrollback clear", async () => {
		const session = await slowTerminalSession(400);
		try {
			await session.mode.renderInitialMessages();
			await session.until(
				() => !session.composer.hasPendingHistoricalReplay() && session.rows().includes("QUEUED-TAIL"),
			);
			expect(session.rows()).toEqual(session.expected);
			// A redraw clears scrollback and writes the transcript again; the clear queues and is dropped.
			session.terminal.stall(0);
			session.mode.ui.requestRender(true, { clearScrollback: true });
			await session.until(() => session.terminal.queuedOutput.includes("QUEUED-0"));
			expect(session.terminal.queuedOutput).toContain("\x1b[3J");
			await session.handoff();
			expect(session.rows()).toEqual(session.expected);
		} finally {
			await session.dispose();
		}
	}, 60_000);

	/** A read tool call and its result: one PNG image. */
	function imageRead(id: string): Message[] {
		return [
			{
				...assistantMsg(""),
				content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.png` } }],
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", data: PNG, mimeType: "image/png" },
				],
				isError: false,
				timestamp: Date.now(),
			},
		];
	}

	/** Image ids placed in `writes`, in order, and those placed before their data was sent there. */
	function kittyPlacements(writes: readonly string[]): { placed: number[]; missing: number[] } {
		const transmitted = new Set<number>();
		const placed: number[] = [];
		const missing: number[] = [];
		for (const match of writes.join("").matchAll(/\x1b_G([^;\x1b]+)(?:;[^\x1b]*)?\x1b\\/g)) {
			const fields = new Map(match[1]!.split(",").map(field => field.split("=") as [string, string]));
			const id = Number(fields.get("i"));
			const action = fields.get("a");
			if (action === "t" || action === "T") transmitted.add(id);
			if (action === "p" || action === "T") {
				placed.push(id);
				if (!transmitted.has(id)) missing.push(id);
			}
		}
		return { placed, missing };
	}

	it("sends Kitty image data in the rebuild after a handoff dropped the frames carrying it", async () => {
		const previousProtocol = TERMINAL.imageProtocol;
		const previousGraphics = { ...getKittyGraphics() };
		setTerminalImageProtocol(ImageProtocol.Kitty);
		setKittyGraphics({ unicodePlaceholders: true });
		// One image in a history page, one on screen in the live tail.
		const session = await slowTerminalSession(40, {
			history: imageRead("history-image"),
			tail: imageRead("tail-image"),
			settings: { "terminal.showImages": true },
		});
		try {
			session.terminal.stall(0);
			await session.mode.renderInitialMessages();
			await session.until(() => session.terminal.queuedOutput.includes("QUEUED-39"));
			expect(session.terminal.queuedOutput).toContain("\x1b_G");
			const afterDrop = session.terminal.delivered.length;
			await session.handoff();
			const resumed = session.terminal.delivered.slice(afterDrop);
			// No image is placed without its data after the drop.
			expect(kittyPlacements(resumed).missing).toEqual([]);
			// The transcript the last scrollback clear left places its images again with their data.
			const lastClear = resumed.findLastIndex(data => data.includes("\x1b[3J"));
			const final = kittyPlacements(resumed.slice(Math.max(0, lastClear)));
			expect([lastClear >= 0, final.missing, final.placed.length > 0]).toEqual([true, [], true]);
			expect(session.rows()).toEqual(session.expected);
		} finally {
			await session.dispose();
			setKittyGraphics(previousGraphics);
			setTerminalImageProtocol(previousProtocol);
		}
	}, 60_000);

	it("keeps a reply still streaming on screen through the rebuild after a handoff lost output", async () => {
		const session = await slowTerminalSession(40);
		const agentSession = session.agentSession;
		const screen = (): string =>
			session.terminal
				.getViewport()
				.map(row => Bun.stripANSI(row))
				.join("\n");
		/** The reply as streamed so far: the agent's in-flight message, outside the session's entries. */
		const stream = async (type: "message_start" | "message_update", text: string): Promise<void> => {
			const message = assistantMsg(text);
			Object.defineProperty(agentSession.agent.state, "streamMessage", { configurable: true, value: message });
			await session.mode.eventController.handleEvent({ type, message } as AgentSessionEvent);
		};
		try {
			await session.mode.renderInitialMessages();
			await session.until(
				() => !session.composer.hasPendingHistoricalReplay() && session.rows().includes("QUEUED-TAIL"),
			);
			Object.defineProperty(agentSession, "isStreaming", { configurable: true, get: () => true });
			await stream("message_start", "PARTIAL-REPLY");
			await stream("message_update", "PARTIAL-REPLY");
			await session.until(() => screen().includes("PARTIAL-REPLY"));
			// An editor or a suspend mid-reply: the terminal stops reading and the handoff drops a frame.
			session.terminal.stall(0);
			session.mode.ui.requestRender(true);
			await session.until(() => session.terminal.queuedOutput.length > 0);
			await session.handoff();
			await stream("message_update", "PARTIAL-REPLY LATER-DELTA");
			await session.until(() => screen().includes("LATER-DELTA"));
			expect({ reply: screen().includes("PARTIAL-REPLY"), later: screen().includes("LATER-DELTA") }).toEqual({
				reply: true,
				later: true,
			});
		} finally {
			Object.defineProperty(agentSession, "isStreaming", { configurable: true, get: () => false });
			await session.dispose();
		}
	}, 60_000);

	/** Make every transcript read of the session fail until the returned spy is restored. */
	function failTranscriptReads(session: Awaited<ReturnType<typeof slowTerminalSession>>) {
		return vi.spyOn(session.agentSession, "buildTranscriptSessionContext").mockImplementation(() => {
			throw new Error("transcript unavailable");
		});
	}

	/** Replay the session until its history and tail are written, and return the components on screen. */
	async function settledTranscript(session: Awaited<ReturnType<typeof slowTerminalSession>>) {
		await session.mode.renderInitialMessages();
		await session.until(
			() => !session.composer.hasPendingHistoricalReplay() && session.rows().includes("QUEUED-TAIL"),
		);
		expect(session.rows()).toEqual(session.expected);
		return [...session.mode.chatContainer.children];
	}

	/** A Ctrl+L redraw; resolves once the transcript it writes has settled. */
	async function redraw(session: Awaited<ReturnType<typeof slowTerminalSession>>): Promise<void> {
		let resets = 0;
		const unsubscribe = session.mode.ui.addPaintListener(paint => {
			if (paint.reset) resets++;
		});
		try {
			session.mode.resetDisplayAfterAppearanceRefresh();
			await session.until(
				() =>
					resets > 0 &&
					!session.composer.hasPendingHistoricalReplay() &&
					session.rows().includes("QUEUED-0") &&
					session.rows().includes("QUEUED-TAIL"),
			);
			await Bun.sleep(200);
		} finally {
			unsubscribe();
		}
	}

	it("writes the history again on the next redraw after a rebuild fails to read the transcript", async () => {
		const session = await slowTerminalSession(40);
		try {
			await settledTranscript(session);
			const reads = failTranscriptReads(session);
			const failure = await session.mode.renderInitialMessages({ clearTerminalHistory: true }).then(
				() => "rebuilt",
				(error: unknown) => String(error),
			);
			reads.mockRestore();
			expect(failure).toContain("transcript unavailable");
			await redraw(session);
			expect(session.rows()).toEqual(session.expected);
		} finally {
			await session.dispose();
		}
	}, 60_000);

	it("returns from an editor handoff whose rebuild fails, keeps the transcript and reports the error", async () => {
		const session = await slowTerminalSession(40);
		const visual = Bun.env.VISUAL;
		try {
			const before = await settledTranscript(session);
			const errors = vi.spyOn(session.mode, "showError");
			const editor = vi.spyOn(InputController.prototype, "openExternalEditor");
			const reads = failTranscriptReads(session);
			// The terminal stops reading: the editor handoff drops a frame.
			session.terminal.stall(0);
			session.mode.ui.requestRender(true);
			await session.until(() => session.terminal.queuedOutput.length > 0);
			Bun.env.VISUAL = "true";
			session.mode.openExternalEditor();
			const returned = await (editor.mock.results[0]?.value as Promise<void>).then(
				() => "returned",
				(error: unknown) => String(error),
			);
			reads.mockRestore();
			expect({
				returned,
				lost: before.filter(child => !session.mode.chatContainer.children.includes(child)).length,
				errors: errors.mock.calls.map(([message]) => message),
			}).toEqual({
				returned: "returned",
				lost: 0,
				errors: ["Could not rebuild the transcript: transcript unavailable"],
			});
		} finally {
			if (visual === undefined) delete Bun.env.VISUAL;
			else Bun.env.VISUAL = visual;
			await session.dispose();
		}
	}, 60_000);

	it("returns from a suspend whose rebuild fails, reports the error and rebuilds on the next redraw", async () => {
		const session = await slowTerminalSession(40);
		try {
			const before = await settledTranscript(session);
			const errors = vi.spyOn(session.mode, "showError");
			const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
			const once = vi.spyOn(process, "once");
			const reads = failTranscriptReads(session);
			// The terminal stops reading: the suspend's stop drops a frame.
			session.terminal.stall(0);
			session.mode.ui.requestRender(true);
			await session.until(() => session.terminal.queuedOutput.length > 0);
			session.mode.handleCtrlZ();
			const onResume = once.mock.calls.find(([signal]) => String(signal) === "SIGCONT")?.[1] as
				| (() => void)
				| undefined;
			kill.mockRestore();
			once.mockRestore();
			if (!onResume) throw new Error("expected a SIGCONT handler");
			process.removeListener("SIGCONT", onResume);
			// `fg`: the kernel delivers SIGCONT.
			let thrown: string | undefined;
			try {
				onResume();
			} catch (error) {
				thrown = String(error);
			}
			reads.mockRestore();
			expect({
				thrown,
				lost: before.filter(child => !session.mode.chatContainer.children.includes(child)).length,
				errors: errors.mock.calls.map(([message]) => message),
			}).toEqual({
				thrown: undefined,
				lost: 0,
				errors: ["Could not rebuild the transcript: transcript unavailable"],
			});
			// The rebuild stays pending: the next redraw that clears scrollback runs it.
			const rebuilds = vi.spyOn(session.mode, "rebuildChatFromMessages");
			await redraw(session);
			expect({ rebuilds: rebuilds.mock.calls.length, rows: session.rows() }).toEqual({
				rebuilds: 1,
				rows: session.expected,
			});
		} finally {
			await session.dispose();
		}
	}, 60_000);

	/**
	 * Hold the next link resolution of `session` until the returned release is
	 * called; later ones resolve as usual.
	 */
	function pauseNextLinkResolution(session: Awaited<ReturnType<typeof slowTerminalSession>>) {
		const resolve = session.mode.resolveAssistantMessageLinkHrefs.bind(session.mode);
		const paused = Promise.withResolvers<void>();
		const release = Promise.withResolvers<ReadonlyMap<string, string>>();
		let calls = 0;
		vi.spyOn(session.mode, "resolveAssistantMessageLinkHrefs").mockImplementation(hrefs => {
			if (calls++ > 0) return resolve(hrefs);
			paused.resolve();
			return release.promise;
		});
		return { paused: paused.promise, release: () => release.resolve(new Map()) };
	}

	it("shows an idle display message after /new cancels a replay held at link resolution", async () => {
		const session = await slowTerminalSession(40, {
			tail: [assistantMsg("See [doc](https://example.test/doc) TAIL-LINK")],
		});
		const screen = (): string =>
			session.terminal
				.getViewport()
				.map(row => Bun.stripANSI(row))
				.join("\n");
		try {
			await settledTranscript(session);
			const links = pauseNextLinkResolution(session);
			const replay = session.mode.renderInitialMessages({ clearTerminalHistory: true });
			await links.paused;
			await session.mode.handleClearCommand();
			links.release();
			await replay;
			// An extension's idle `sendMessage({ display: true })`.
			await session.agentSession.sendCustomMessage({
				customType: "idle-notice",
				content: "IDLE-NOTICE",
				display: true,
			});
			await session.until(() => screen().includes("IDLE-NOTICE"));
			expect({ gate: session.mode.initialChatRendered, shown: screen().includes("IDLE-NOTICE") }).toEqual({
				gate: true,
				shown: true,
			});
		} finally {
			await session.dispose();
		}
	}, 60_000);

	it("restarts interrupted history with one scrollback clear when a superseding rebuild fails", async () => {
		// The history replay holds at its link resolution, so it is still to write when the rebuilds come.
		const session = await slowTerminalSession(40, {
			history: [assistantMsg("See [doc](https://example.test/doc) HISTORY-LINK")],
		});
		const clears = (from = 0): number =>
			session.terminal.delivered.slice(from).filter(data => data.includes("\x1b[3J")).length;
		try {
			const clearsBeforeReplay = clears();
			const links = pauseNextLinkResolution(session);
			await session.mode.renderInitialMessages();
			await links.paused;
			expect(session.composer.hasPendingHistoricalReplay()).toBeTrue();
			// Count from after the clear the initial render wrote.
			await session.until(() => clears() > clearsBeforeReplay);
			const before = session.terminal.delivered.length;
			const reads = failTranscriptReads(session);
			// The first request is superseded by the second before it starts; the second fails.
			const first = session.mode.renderInitialMessages({ clearTerminalHistory: true }).then(
				() => "settled",
				(error: unknown) => String(error),
			);
			const second = session.mode.renderInitialMessages({ clearTerminalHistory: true }).then(
				() => "settled",
				(error: unknown) => {
					reads.mockRestore();
					return String(error);
				},
			);
			const outcomes = [await first, await second];
			await session.until(
				() =>
					!session.composer.hasPendingHistoricalReplay() &&
					session.rows().includes("QUEUED-39") &&
					session.rows().includes("QUEUED-TAIL"),
			);
			await Bun.sleep(200);
			expect({ outcomes, clears: clears(before), rows: session.rows() }).toEqual({
				outcomes: ["settled", "Error: transcript unavailable"],
				clears: 1,
				rows: session.expected,
			});
		} finally {
			await session.dispose();
		}
	}, 60_000);

	for (const when of ["before", "after"] as const) {
		it(`clears the old transcript from the screen when /new cancels a replay ${when} it builds its replacement`, async () => {
			const session = await slowTerminalSession(40, { tail: [userMsg("OLD-VISIBLE")] });
			const screen = (): string =>
				session.terminal
					.getViewport()
					.map(row => Bun.stripANSI(row))
					.join("\n");
			try {
				await settledTranscript(session);
				expect(screen()).toContain("OLD-VISIBLE");
				const displayed = session.mode.chatContainer;
				// Hold the replay once it has swapped in its detached container, before or after it
				// builds the replacement transcript there.
				const build = session.mode.renderSessionContextIncrementally.bind(session.mode);
				const held = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				vi.spyOn(session.mode, "renderSessionContextIncrementally").mockImplementationOnce(async (...args) => {
					if (when === "after") await build(...args);
					held.resolve();
					await proceed.promise;
					if (when === "before") await build(...args);
				});
				const replay = session.mode.renderInitialMessages({ clearTerminalHistory: true });
				await held.promise;
				expect(session.mode.chatContainer).not.toBe(displayed);
				await session.mode.handleClearCommand();
				proceed.resolve();
				await replay;
				// A new turn in the new session.
				await session.agentSession.sendCustomMessage({
					customType: "new-turn",
					content: "NEW-TURN",
					display: true,
				});
				await session.until(() => screen().includes("NEW-TURN"));
				const buffer = session.terminal
					.getScrollBuffer()
					.map(row => Bun.stripANSI(row))
					.join("\n");
				expect({
					old: buffer.match(/QUEUED-\d+|OLD-VISIBLE/g) ?? [],
					status: screen().includes("New session started"),
					newTurn: screen().includes("NEW-TURN"),
				}).toEqual({ old: [], status: true, newTurn: true });
			} finally {
				await session.dispose();
			}
		}, 60_000);
	}

	for (const [command, run] of [
		["/new", (mode: InteractiveMode) => mode.handleClearCommand()],
		["/clear's in-place context reset", (mode: InteractiveMode) => mode.handleResetContextCommand()],
	] as const) {
		it(`replays no history from before ${command} on the redraw it requests`, async () => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
			const test = await createTestSession({ inMemory: true });
			for (let index = 0; index < 20; index++) test.sessionManager.appendMessage(userMsg(`BEFORE-${index}`));
			test.sessionManager.appendCompaction("summary", undefined, "", 100);
			test.sessionManager.appendMessage(userMsg("BEFORE-TAIL"));
			const terminal = new VirtualTerminal(100, 24);
			const composer = new Composer({ terminal });
			const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
			vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
			const errors = vi.spyOn(mode, "showError");
			const shown = (marker: RegExp): number =>
				terminal
					.getScrollBuffer()
					.map(row => Bun.stripANSI(row))
					.filter(row => marker.test(row)).length;
			try {
				await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
				await mode.renderInitialMessages();
				await terminal.waitForRender(() => shown(/BEFORE-19\b/) > 0 && !composer.hasPendingHistoricalReplay());
				let resets = 0;
				const unsubscribe = mode.ui.addPaintListener(paint => {
					if (paint.reset) resets++;
				});
				await run(mode);
				await terminal.waitForRender(() => resets > 0 && !composer.hasPendingHistoricalReplay());
				await Bun.sleep(200);
				unsubscribe();
				// The command cleared scrollback; nothing from before it comes back, and nothing fails.
				expect({ command, before: shown(/BEFORE-/), errors: errors.mock.calls }).toEqual({
					command,
					before: 0,
					errors: [],
				});
			} finally {
				mode.stop();
				await test.cleanup();
			}
		});
	}

	it("keeps a turn added after an empty post-reset tail out of the stored history on a redraw", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		test.sessionManager.appendMessage(userMsg("PRE-CLEAR"));
		test.sessionManager.appendResetBoundary();
		const terminal = new VirtualTerminal(100, 24);
		const composer = new Composer({ terminal });
		const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		// The whole buffer: scrollback and the screen below it.
		const shown = (marker: string): number =>
			terminal
				.getScrollBuffer()
				.map(row => Bun.stripANSI(row))
				.filter(row => row.includes(marker)).length;
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() => shown("PRE-CLEAR") > 0);
			// A new turn after the reset joins the live tail.
			const prompt = userMsg("NEW-PROMPT");
			test.sessionManager.appendMessage(prompt);
			mode.addMessageToChat(prompt);
			mode.ui.requestRender();
			await terminal.waitForRender(() => shown("NEW-PROMPT") > 0);
			// A redraw replays the stored history, then the tail.
			let resets = 0;
			const unsubscribe = mode.ui.addPaintListener(paint => {
				if (paint.reset) resets++;
			});
			mode.ui.requestRender(true, { clearScrollback: true });
			await terminal.waitForRender(() => resets > 0 && shown("PRE-CLEAR") > 0 && shown("NEW-PROMPT") > 0);
			await Bun.sleep(200);
			unsubscribe();
			expect({ pre: shown("PRE-CLEAR"), prompt: shown("NEW-PROMPT") }).toEqual({ pre: 1, prompt: 1 });
		} finally {
			mode.stop();
			await test.cleanup();
		}
	});

	it("writes pre-compaction history to the interactive debug transcript", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		test.sessionManager.appendMessage(userMsg("DEBUG-OLD"));
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("DEBUG-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const mode = new InteractiveMode(
			test.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			new Composer({ terminal }),
		);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		const status = vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		let dumpPath: string | undefined;
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await mode.handleDebugTranscriptCommand();
			const message = status.mock.calls.at(-1)?.[0] ?? "";
			dumpPath = message.match(/^Debug transcript written to:\n(.+)$/)?.[1];
			if (!dumpPath) throw new Error(`debug transcript path missing: ${message}`);
			const text = await Bun.file(dumpPath).text();
			expect(text).toContain("DEBUG-OLD");
			expect(text).toContain("DEBUG-TAIL");
		} finally {
			mode.stop();
			await test.cleanup();
			if (dumpPath) await fs.unlink(dumpPath);
		}
	});

	it("cancels an ANSI debug export without writing a partial file or retaining its components", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		for (let index = 0; index < 40; index++) test.sessionManager.appendMessage(userMsg(`CANCEL-OLD-${index}`));
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("CANCEL-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const composer = new Composer({ terminal });
		const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		const errors = vi.spyOn(mode, "showError").mockImplementation(() => {});
		const status = vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		const originalAdd = TranscriptContainer.prototype.addChild;
		let captured: WeakRef<UserMessageComponent> | undefined;
		let replacement: Promise<void> | undefined;
		let restoreWrites: (() => void) | undefined;
		let unexpectedDumpPath: string | undefined;
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() => !composer.hasPendingHistoricalReplay());
			const writes = vi.spyOn(Bun, "write");
			restoreWrites = () => writes.mockRestore();
			TranscriptContainer.prototype.addChild = function (component) {
				if (
					!captured &&
					component instanceof UserMessageComponent &&
					Bun.stripANSI(component.render(100).join("\n")).includes("CANCEL-OLD-0")
				) {
					captured = new WeakRef(component);
					replacement = mode.renderInitialMessages({ clearTerminalHistory: true });
				}
				originalAdd.call(this, component);
			};
			await mode.handleDebugTranscriptCommand();
			unexpectedDumpPath = status.mock.calls
				.map(([message]) => message.match(/^Debug transcript written to:\n(.+)$/)?.[1])
				.find(Boolean);
			TranscriptContainer.prototype.addChild = originalAdd;
			await replacement;
			expect(captured).toBeDefined();
			expect(errors.mock.calls.some(([message]) => message.includes("changed while rendering"))).toBeTrue();
			expect(status.mock.calls.some(([message]) => message.startsWith("Debug transcript written"))).toBeFalse();
			expect(
				writes.mock.calls.some(([target]) => typeof target === "string" && target.endsWith("-tmp.txt")),
			).toBeFalse();
			for (let pass = 0; pass < 5; pass++) {
				await new Promise<void>(resolve => setImmediate(resolve));
				Bun.gc(true);
			}
			expect(captured?.deref()).toBeUndefined();
		} finally {
			TranscriptContainer.prototype.addChild = originalAdd;
			restoreWrites?.();
			mode.stop();
			await test.cleanup();
			if (unexpectedDumpPath) await fs.unlink(unexpectedDumpPath);
		}
	});

	it("reports an ANSI debug history read failure without writing a partial file and permits a retry", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		test.sessionManager.appendMessage(userMsg("RETRY-OLD"));
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("RETRY-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const composer = new Composer({ terminal });
		const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		const errors = vi.spyOn(mode, "showError").mockImplementation(() => {});
		const status = vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		let dumpPath: string | undefined;
		let unexpectedDumpPath: string | undefined;
		let restoreWrites: (() => void) | undefined;
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() => !composer.hasPendingHistoricalReplay());
			const build = test.session.buildTranscriptSessionContext.bind(test.session);
			const failing = vi.spyOn(test.session, "buildTranscriptSessionContext").mockImplementation(options => {
				if (options?.collapseCompactedHistory === false) throw new Error("forced history read failure");
				return build(options);
			});
			const writes = vi.spyOn(Bun, "write");
			restoreWrites = () => writes.mockRestore();
			await mode.handleDebugTranscriptCommand();
			unexpectedDumpPath = status.mock.calls
				.map(([message]) => message.match(/^Debug transcript written to:\n(.+)$/)?.[1])
				.find(Boolean);
			expect(errors.mock.calls.some(([message]) => message.includes("forced history read failure"))).toBeTrue();
			expect(status.mock.calls.some(([message]) => message.startsWith("Debug transcript written"))).toBeFalse();
			expect(
				writes.mock.calls.some(([target]) => typeof target === "string" && target.endsWith("-tmp.txt")),
			).toBeFalse();
			writes.mockRestore();
			restoreWrites = undefined;
			failing.mockRestore();
			await mode.handleDebugTranscriptCommand();
			const message = status.mock.calls.at(-1)?.[0] ?? "";
			dumpPath = message.match(/^Debug transcript written to:\n(.+)$/)?.[1];
			if (!dumpPath) throw new Error(`debug transcript retry path missing: ${message}`);
			const text = await Bun.file(dumpPath).text();
			expect(text).toContain("RETRY-OLD");
			expect(text).toContain("RETRY-TAIL");
		} finally {
			restoreWrites?.();
			mode.stop();
			await test.cleanup();
			if (dumpPath) await fs.unlink(dumpPath);
			if (unexpectedDumpPath && unexpectedDumpPath !== dumpPath) await fs.unlink(unexpectedDumpPath);
		}
	});

	it("never writes a debug transcript that mixes stored history with a newer compaction", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		test.sessionManager.appendMessage(userMsg("EXPORT-OLD"));
		test.sessionManager.appendMessage(assistantMsg("See [doc](https://example.test/doc) EXPORT-LINK"));
		test.sessionManager.appendCompaction("first summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("EXPORT-MIDDLE"));
		const terminal = new VirtualTerminal(100, 24);
		const composer = new Composer({ terminal });
		const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		const errors = vi.spyOn(mode, "showError").mockImplementation(() => {});
		const status = vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		const writtenPaths = (): string[] =>
			status.mock.calls
				.map(([message]) => message.match(/^Debug transcript written to:\n(.+)$/)?.[1])
				.filter((value): value is string => value !== undefined);
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() => !composer.hasPendingHistoricalReplay());
			const resolve = mode.resolveAssistantMessageLinkHrefs.bind(mode);
			const paused = Promise.withResolvers<void>();
			const release = Promise.withResolvers<ReadonlyMap<string, string>>();
			let calls = 0;
			vi.spyOn(mode, "resolveAssistantMessageLinkHrefs").mockImplementation(hrefs => {
				if (calls++ > 0) return resolve(hrefs);
				paused.resolve();
				return release.promise;
			});
			const dump = mode.handleDebugTranscriptCommand();
			await paused.promise;
			test.sessionManager.appendCompaction("second summary", undefined, "", 100);
			test.sessionManager.appendMessage(userMsg("EXPORT-NEW"));
			mode.rebuildChatFromMessages();
			release.resolve(new Map());
			await dump;
			expect(writtenPaths()).toEqual([]);
			expect(errors.mock.calls.some(([message]) => message.includes("changed while rendering"))).toBeTrue();
			await terminal.waitForRender(() => !composer.hasPendingHistoricalReplay());
			await mode.handleDebugTranscriptCommand();
			const [dumpPath] = writtenPaths();
			if (!dumpPath) throw new Error("debug transcript retry was not written");
			const text = await Bun.file(dumpPath).text();
			const order = ["EXPORT-OLD", "EXPORT-LINK", "EXPORT-MIDDLE", "EXPORT-NEW"].map(marker => text.indexOf(marker));
			expect(order.every(index => index >= 0)).toBeTrue();
			expect(order).toEqual([...order].sort((left, right) => left - right));
		} finally {
			mode.stop();
			await test.cleanup();
			for (const path of writtenPaths()) await fs.unlink(path);
		}
	});

	it("preserves historical text when the terminal resizes during replay", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		const tokens = Array.from({ length: 2500 }, (_, i) => `T${String(i).padStart(4, "0")}`);
		test.sessionManager.appendMessage(userMsg(tokens.join(" ")));
		for (let index = 0; index < 40; index++) test.sessionManager.appendMessage(userMsg(`RESIZE-NEXT-${index}`));
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("RESIZE-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const composer = new Composer({ terminal, preferences: { resizeScrollback: "preserve" } });
		const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		let resized = false;
		const unsubscribe = mode.ui.addPaintListener(paint => {
			if (!resized && paint.history.some(row => Bun.stripANSI(row).includes("T0000"))) {
				expect(composer.hasPendingHistoricalReplay()).toBeTrue();
				resized = true;
				terminal.resize(40, 24);
			}
		});
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() => resized && !composer.hasPendingHistoricalReplay());
			const text = terminal.getScrollBuffer().map(Bun.stripANSI).join("\n");
			expect(Array.from(text.match(/\bT\d{4}\b/g) ?? [])).toEqual(tokens);
		} finally {
			unsubscribe();
			mode.stop();
			await test.cleanup();
		}
	});

	it("keeps repeated waiting polls collapsed across historical batch boundaries", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		for (let index = 0; index < 30; index++) test.sessionManager.appendMessage(userMsg(`FILLER-${index}`));
		for (const id of ["wait-1", "wait-2"]) {
			test.sessionManager.appendMessage({
				...assistantMsg(""),
				content: [{ type: "toolCall", id, name: "wait", arguments: {} }],
				stopReason: "toolUse",
			});
			test.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "wait",
				content: [{ type: "text", text: "" }],
				isError: false,
				details: {
					op: "wait",
					jobs: ["j0", "j1"].map(job => ({
						id: job,
						type: "task",
						status: "running",
						label: job,
						durationMs: 1000,
					})),
				},
				timestamp: Date.now(),
			});
		}
		test.sessionManager.appendMessage(userMsg("HISTORY-END"));
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("LIVE-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const mode = new InteractiveMode(
			test.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			new Composer({ terminal }),
		);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() =>
				terminal.getScrollBuffer().some(row => Bun.stripANSI(row).includes("HISTORY-END")),
			);
			const history = terminal.getScrollBuffer().map(Bun.stripANSI).join("\n");
			expect(history).toContain("HISTORY-END");
			expect(history.match(/✔ wait/g)).toHaveLength(1);
		} finally {
			mode.stop();
			await test.cleanup();
		}
	});

	it("keeps pre-clear messages available when the full transcript is selected", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		for (let index = 0; index < 40; index++) test.sessionManager.appendMessage(userMsg(`BEFORE-CLEAR-${index}`));
		test.sessionManager.appendResetBoundary();
		test.sessionManager.appendMessage(userMsg("AFTER-CLEAR"));
		const terminal = new VirtualTerminal(100, 24);
		const mode = new InteractiveMode(
			test.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			new Composer({ terminal }),
		);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(() =>
				terminal.getScrollBuffer().some(row => Bun.stripANSI(row).includes("BEFORE-CLEAR-39")),
			);
			const history = terminal.getScrollBuffer().map(Bun.stripANSI).join("\n");
			expect(history).toContain("BEFORE-CLEAR-0");
			expect(history).toContain("BEFORE-CLEAR-39");
			expect(Bun.stripANSI(mode.chatContainer.render(100).join("\n"))).toContain("AFTER-CLEAR");
		} finally {
			mode.stop();
			await test.cleanup();
		}
	});

	it("refuses an in-place rewind when the stored history boundary changes", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		let previous = "";
		for (let index = 0; index < 40; index++)
			previous = test.sessionManager.appendMessage(userMsg(`HISTORY-${index}`));
		const kept = userMsg("KEPT-TURN");
		const keptId = test.sessionManager.appendMessage(kept);
		test.sessionManager.appendCompaction("summary", undefined, keptId, 100);
		test.sessionManager.appendMessage(userMsg("AFTER-COMPACTION"));
		const terminal = new VirtualTerminal(100, 24);
		const composer = new Composer({ terminal });
		const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			await terminal.waitForRender(
				() =>
					!composer.hasPendingHistoricalReplay() &&
					terminal.getScrollBuffer().some(row => Bun.stripANSI(row).includes("HISTORY-39")),
			);
			expect(composer.hasPendingHistoricalReplay()).toBeFalse();
			test.sessionManager.branch(previous);
			expect(mode.truncateTranscriptFromMessage(kept)).toBeFalse();
		} finally {
			mode.stop();
			await test.cleanup();
		}
	});

	it("restores the whole transcript when a native terminal connects after ANSI replay", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const test = await createTestSession({ inMemory: true });
		test.sessionManager.appendMessage(userMsg("NATIVE-SWITCH-OLD"));
		test.sessionManager.appendCompaction("summary", undefined, "", 100);
		test.sessionManager.appendMessage(userMsg("NATIVE-SWITCH-TAIL"));
		const terminal = new VirtualTerminal(100, 24);
		const mode = new InteractiveMode(
			test.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			new Composer({ terminal }),
		);
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		try {
			await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
			await mode.renderInitialMessages();
			expect(Bun.stripANSI(mode.chatContainer.render(100).join("\n"))).not.toContain("NATIVE-SWITCH-OLD");
			setNativeRendering(true);
			await terminal.waitForRender(() =>
				Bun.stripANSI(mode.chatContainer.render(100).join("\n")).includes("NATIVE-SWITCH-OLD"),
			);
			expect(Bun.stripANSI(mode.chatContainer.render(100).join("\n"))).toContain("NATIVE-SWITCH-OLD");
			const surface = mode.composer.describeSurface({
				cols: 100,
				reduceMotion: false,
				dark: true,
				supports: () => true,
				feature: () => true,
			});
			const nativeRows = surface.main.flatMap(child => ("render" in child ? child.render(100) : []));
			expect(Bun.stripANSI(nativeRows.join("\n"))).toContain("NATIVE-SWITCH-OLD");
		} finally {
			mode.stop();
			setNativeRendering(false);
			await test.cleanup();
		}
	});

	it("keeps a reply still streaming on screen when a native terminal connects mid-reply", async () => {
		const session = await slowTerminalSession(40);
		const agentSession = session.agentSession;
		const transcript = (): string => Bun.stripANSI(session.mode.chatContainer.render(100).join("\n"));
		/** The reply as streamed so far: the agent's in-flight message, outside the session's entries. */
		const stream = async (type: "message_start" | "message_update", text: string): Promise<void> => {
			const message = assistantMsg(text);
			Object.defineProperty(agentSession.agent.state, "streamMessage", { configurable: true, value: message });
			await session.mode.eventController.handleEvent({ type, message } as AgentSessionEvent);
		};
		try {
			await settledTranscript(session);
			Object.defineProperty(agentSession, "isStreaming", { configurable: true, get: () => true });
			await stream("message_start", "PARTIAL-REPLY");
			await stream("message_update", "PARTIAL-REPLY");
			await session.until(() => transcript().includes("PARTIAL-REPLY"));
			setNativeRendering(true);
			// The native view holds the whole document: the rebuild brings the stored history back.
			await session.until(() => transcript().includes("QUEUED-0"));
			await stream("message_update", "PARTIAL-REPLY LATER-DELTA");
			await session.until(() => transcript().includes("LATER-DELTA"));
			expect({
				history: transcript().includes("QUEUED-0"),
				replies: transcript().match(/PARTIAL-REPLY/g)?.length ?? 0,
				later: transcript().includes("LATER-DELTA"),
			}).toEqual({ history: true, replies: 1, later: true });
		} finally {
			Object.defineProperty(agentSession, "isStreaming", { configurable: true, get: () => false });
			setNativeRendering(false);
			await session.dispose();
		}
	}, 60_000);

	/**
	 * An extension whose assistant text renderer tags each `…-REPLY` with `version.current`, and
	 * whose transcript presenter draws each `call-…` tool call and each advisor card as one compact
	 * `CALL-v<version>` or `ADVISOR-v<version>` row.
	 */
	function installVersionedRenderer(mode: InteractiveMode, agentSession: AgentSession, cwd: string) {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		cfgExtensionTranscriptPresenters.set(mode.settings, true);
		const version = { current: 1 };
		const extension: Extension = {
			path: "/test/versioned.ts",
			resolvedPath: "/test/versioned.ts",
			handlers: new Map(),
			tools: new Map(),
			assistantThinkingRenderers: [],
			assistantTextRenderers: [({ text }) => text.replace(/-REPLY\b/, `-REPLY-v${version.current}`)],
			transcriptPresenters: [
				block => {
					if (block.type === "toolCall" && block.id.startsWith("call-"))
						return { compact: { label: `CALL-v${version.current}` } };
					if (
						block.type === "message" &&
						block.message.role === "custom" &&
						block.message.customType === "advisor"
					)
						return { compact: { label: `ADVISOR-v${version.current}` } };
					return undefined;
				},
			],
			linkSchemes: [],
			fileWriteFallbackHandlers: [],
			fileDeleteFallbackHandlers: [],
			messageRenderers: new Map(),
			composerShapes: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			cwd,
			agentSession.sessionManager,
			agentSession.modelRegistry,
			undefined,
			mode.settings,
		);
		Object.defineProperty(agentSession, "extensionRunner", { configurable: true, get: () => runner });
		return { version, runner };
	}

	for (const where of ["stored history", "live tail"] as const) {
		it(`redraws a reply in the ${where} in scrollback with one rebuild when an extension asks`, async () => {
			let renderer: ReturnType<typeof installVersionedRenderer> | undefined;
			const reply = { ...assistantMsg(`${where === "stored history" ? "HISTORY" : "TAIL"}-REPLY`), timestamp: 11 };
			const session = await slowTerminalSession(40, {
				history: where === "stored history" ? [reply] : [],
				// Enough after the reply that its rows retire to scrollback.
				tail: where === "live tail" ? [reply, ...Array.from({ length: 30 }, (_, i) => userMsg(`FILLER-${i}`))] : [],
				beforeInit: (mode, agentSession, cwd) => {
					renderer = installVersionedRenderer(mode, agentSession, cwd);
				},
			});
			const buffer = (): string =>
				session.terminal
					.getScrollBuffer()
					.map(row => Bun.stripANSI(row))
					.join("\n");
			try {
				await settledTranscript(session);
				expect(buffer()).toContain("-REPLY-v1");
				const rebuilds = vi.spyOn(session.mode, "rebuildTranscriptScrollback");
				renderer!.version.current = 2;
				session.agentSession.extensionRunner!.getUIContext().rerenderMessage(11);
				await session.until(
					() =>
						buffer().includes("-REPLY-v2") &&
						!session.composer.hasPendingHistoricalReplay() &&
						session.rows().includes("QUEUED-TAIL"),
				);
				await Bun.sleep(200);
				expect({
					rebuilds: rebuilds.mock.calls.length,
					v1: buffer().match(/-REPLY-v1/g)?.length ?? 0,
					v2: buffer().match(/-REPLY-v2/g)?.length ?? 0,
					rows: session.rows(),
				}).toEqual({ rebuilds: 1, v1: 0, v2: 1, rows: session.expected });
			} finally {
				await session.dispose();
			}
		}, 60_000);
	}

	/** A reply that calls `grep` once (`id`), and the call's result. */
	function toolCallTurn(id: string): Message[] {
		return [
			{
				...assistantMsg(""),
				content: [{ type: "toolCall", id, name: "grep", arguments: { pattern: "needle" } }],
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "grep",
				content: [{ type: "text", text: "match" }],
				isError: false,
				timestamp: Date.now(),
			},
		];
	}

	for (const where of ["stored history", "live tail"] as const) {
		it(`asks the presenters again for a call in the ${where} with one rebuild when an extension refreshes it`, async () => {
			let extension: ReturnType<typeof installVersionedRenderer> | undefined;
			const call = toolCallTurn("call-refreshed");
			const session = await slowTerminalSession(40, {
				history: where === "stored history" ? call : [],
				// Enough after the call that its rows retire to scrollback.
				tail:
					where === "live tail" ? [...call, ...Array.from({ length: 30 }, (_, i) => userMsg(`FILLER-${i}`))] : [],
				beforeInit: (mode, agentSession, cwd) => {
					extension = installVersionedRenderer(mode, agentSession, cwd);
				},
			});
			const buffer = (): string =>
				session.terminal
					.getScrollBuffer()
					.map(row => Bun.stripANSI(row))
					.join("\n");
			try {
				await settledTranscript(session);
				expect(buffer()).toContain("CALL-v1");
				const rebuilds = vi.spyOn(session.mode, "rebuildTranscriptScrollback");
				extension!.version.current = 2;
				session.agentSession.extensionRunner!.getUIContext().refreshTranscript(["call-refreshed"]);
				await session.until(
					() =>
						buffer().includes("CALL-v2") &&
						!session.composer.hasPendingHistoricalReplay() &&
						session.rows().includes("QUEUED-TAIL"),
				);
				await Bun.sleep(200);
				expect({
					rebuilds: rebuilds.mock.calls.length,
					v1: buffer().match(/CALL-v1/g)?.length ?? 0,
					v2: buffer().match(/CALL-v2/g)?.length ?? 0,
					rows: session.rows(),
				}).toEqual({ rebuilds: 1, v1: 0, v2: 1, rows: session.expected });
			} finally {
				await session.dispose();
			}
		}, 60_000);
	}

	it("redraws a call in the stored history with one rebuild when the transcript presenters change", async () => {
		const session = await slowTerminalSession(40, {
			history: toolCallTurn("call-presented"),
			beforeInit: installVersionedRenderer,
		});
		const buffer = (): string =>
			session.terminal
				.getScrollBuffer()
				.map(row => Bun.stripANSI(row))
				.join("\n");
		try {
			await settledTranscript(session);
			expect(buffer()).toContain("CALL-v1");
			const rebuilds = vi.spyOn(session.mode, "rebuildTranscriptScrollback");
			// Turning presenters off leaves none: the call draws its full card again.
			cfgExtensionTranscriptPresenters.set(session.mode.settings, false);
			await session.until(
				() =>
					!buffer().includes("CALL-v1") &&
					!session.composer.hasPendingHistoricalReplay() &&
					session.rows().includes("QUEUED-TAIL"),
			);
			await Bun.sleep(200);
			expect({
				rebuilds: rebuilds.mock.calls.length,
				compact: buffer().match(/CALL-v1/g)?.length ?? 0,
				rows: session.rows(),
			}).toEqual({ rebuilds: 1, compact: 0, rows: session.expected });
		} finally {
			await session.dispose();
		}
	}, 60_000);

	for (const how of ["by its id", "for every block"] as const) {
		it(`redraws an idle advisor card in the stored history with one rebuild when refreshed ${how}`, async () => {
			let extension: ReturnType<typeof installVersionedRenderer> | undefined;
			const session = await slowTerminalSession(40, {
				// Sent while idle: journaled as a `custom_message` entry, named by its timestamp.
				journal: manager =>
					manager.appendCustomMessageEntry(
						"advisor",
						'<advisory severity="concern">\nCheck the cut.\n</advisory>',
						true,
						{ notes: [{ note: "Check the cut.", severity: "concern" }] },
						"agent",
						5_000,
					),
				beforeInit: (mode, agentSession, cwd) => {
					extension = installVersionedRenderer(mode, agentSession, cwd);
				},
			});
			const buffer = (): string =>
				session.terminal
					.getScrollBuffer()
					.map(row => Bun.stripANSI(row))
					.join("\n");
			try {
				await settledTranscript(session);
				expect(buffer()).toContain("ADVISOR-v1");
				const rebuilds = vi.spyOn(session.mode, "rebuildTranscriptScrollback");
				if (how === "by its id") {
					extension!.version.current = 2;
					session.agentSession.extensionRunner!.getUIContext().refreshTranscript(["5000"]);
				} else {
					// Turning presenters off asks every block again; the card draws in full.
					cfgExtensionTranscriptPresenters.set(session.mode.settings, false);
				}
				await session.until(
					() =>
						!buffer().includes("ADVISOR-v1") &&
						!session.composer.hasPendingHistoricalReplay() &&
						session.rows().includes("QUEUED-TAIL"),
				);
				await Bun.sleep(200);
				expect({
					rebuilds: rebuilds.mock.calls.length,
					v1: buffer().match(/ADVISOR-v1/g)?.length ?? 0,
					v2: buffer().match(/ADVISOR-v2/g)?.length ?? 0,
					rows: session.rows(),
				}).toEqual({ rebuilds: 1, v1: 0, v2: how === "by its id" ? 1 : 0, rows: session.expected });
			} finally {
				await session.dispose();
			}
		}, 60_000);
	}

	/** A detached `task` call (`task-bg`) and the "running" result it persisted for job `job-bg`. */
	function backgroundTaskTurn(): Message[] {
		return [
			{
				...assistantMsg(""),
				content: [
					{
						type: "toolCall",
						id: "task-bg",
						name: "task",
						arguments: { tasks: [{ name: "Bg", agent: "task", task: "background work" }] },
					},
				],
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: "task-bg",
				toolName: "task",
				content: [{ type: "text", text: "Spawned agent `Bg`..." }],
				details: backgroundTaskDetails("running", "spawned"),
				isError: false,
				timestamp: Date.now(),
			},
		];
	}

	/** Task details for job `job-bg` in `state`, its one agent's current tool argument `marker`. */
	function backgroundTaskDetails(state: "running" | "completed", marker: string) {
		return {
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 20,
			progress: [
				{
					index: 0,
					id: "Bg",
					agent: "task",
					agentSource: "bundled",
					status: "running",
					task: "Background work",
					description: "Background work",
					currentTool: "grep",
					currentToolArgs: marker,
					recentTools: [],
					recentOutput: [],
					toolCount: 1,
					requests: 1,
					tokens: 10,
					cost: 0,
					durationMs: 20,
				},
			],
			async: { state, jobId: "job-bg", type: "task" },
		};
	}

	/** The frame job `job-bg`'s call `task-bg` reports in `state`, its agent's current tool argument `marker`. */
	function jobFrame(
		state: "running" | "completed",
		marker: string,
		details: unknown = backgroundTaskDetails(state, marker),
	): Extract<AgentSessionEvent, { type: "tool_execution_update" }> {
		return {
			type: "tool_execution_update",
			toolCallId: "task-bg",
			toolName: "task",
			args: { tasks: [{ name: "Bg", agent: "task", task: "background work" }] },
			partialResult: { content: [{ type: "text", text: `Background task Bg: ${marker}` }], details },
		};
	}

	/** Task details of a batch call: job `job-1` of agent `Bg` and, beside it, agent `Bg-2`, in `state`. */
	function batchDetails(state: "running" | "completed", marker: string) {
		const details = backgroundTaskDetails(state, marker);
		return {
			...details,
			progress: [details.progress[0], { ...details.progress[0], index: 1, id: "Bg-2" }],
			async: { state, jobId: "job-1", type: "task" },
		};
	}

	/** Larger than any value an entry before a compaction's cut keeps in memory. */
	const COLD_BODY = "x".repeat(4096);
	/** Turns of the cold history, each a prompt, a background task call and its result. */
	const COLD_TURNS = 2000;

	/**
	 * A session reopened from a file whose history, as `write` writes it, lies behind a compaction's cut, so that
	 * the cold store reads each of its values back on access; at least `cold` of its entries are cold.
	 */
	async function coldHistory(
		dir: string,
		write: (sessionManager: SessionManager) => void,
		cold: number,
	): Promise<SessionManager> {
		const writer = SessionManager.create(dir, path.join(dir, "sessions"));
		write(writer);
		writer.appendMessage(userMsg("KEPT"));
		writer.appendCompaction("summary", undefined, writer.getEntries().at(-1)!.id, 100);
		await writer.close();
		const file = writer.getSessionFile();
		if (file === undefined) throw new Error("the cold history has no session file");
		const sessionManager = await SessionManager.open(file);
		await sessionManager.loadHistory();
		if (sessionManager.coldStoreStats().coldEntries < cold) throw new Error("the history is not cold");
		return sessionManager;
	}

	/**
	 * Writes {@link COLD_TURNS} turns that each made a background task call whose job has ended, with the entries
	 * `job` writes before the turn at `at`.
	 */
	function endedTaskTurns(writer: SessionManager, job: (sessionManager: SessionManager) => void, at: number): void {
		for (let index = 0; index <= COLD_TURNS; index++) {
			if (index === at) job(writer);
			if (index === COLD_TURNS) break;
			const id = `task-old-${index}`;
			writer.appendMessage(userMsg(`OLD-${index} ${COLD_BODY}`));
			writer.appendMessage({
				...assistantMsg(""),
				content: [{ type: "toolCall", id, name: "task", arguments: { tasks: [] } }],
				stopReason: "toolUse",
			});
			const details = backgroundTaskDetails("running", COLD_BODY);
			writer.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "task",
				content: [{ type: "text", text: "Spawned" }],
				details: {
					...details,
					progress: [{ ...details.progress[0], id: `Old-${index}` }],
					async: { state: "running", jobId: `job-old-${index}`, type: "task" },
				},
				isError: false,
				timestamp: Date.now(),
			});
		}
	}

	interface RunningJob {
		readonly id: string;
		readonly type: string;
		readonly agentId?: string;
		readonly label?: string;
	}

	/** Writes the prompt `JOB-PROMPT` and `backgroundTaskTurn`'s call and result. */
	function promptedJobTurn(sessionManager: SessionManager): void {
		sessionManager.appendMessage(userMsg("JOB-PROMPT"));
		for (const message of backgroundTaskTurn()) sessionManager.appendMessage(message);
	}

	/**
	 * A terminal session over the {@link endedTaskTurns} of {@link coldHistory} that replays at most its 40 newest
	 * stored messages, shown while `jobs` run (by default the job of `backgroundTaskTurn`'s call), with `frames`
	 * (by default one running frame of that call) sent through the session before it is shown. `reads()` counts the
	 * records the cold store has read back; `rebuild()` returns the live chat's text after a rebuild; `frame()` sends
	 * a later frame through the session and waits until the live chat shows what `shown` looks for.
	 */
	async function coldJobSession(options: {
		job?: (sessionManager: SessionManager) => void;
		at?: number;
		tail?: Message[];
		jobs?: readonly RunningJob[];
		frames?: Extract<AgentSessionEvent, { type: "tool_execution_update" }>[];
	}) {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cold-jobs-"));
		const sessionManager = await coldHistory(
			dir,
			writer => endedTaskTurns(writer, options.job ?? promptedJobTurn, options.at ?? COLD_TURNS),
			COLD_TURNS * 2,
		);
		const state = { jobs: options.jobs ?? [{ id: "job-bg", type: "task", agentId: "Bg" }] };
		const session = await slowTerminalSession(40, {
			sessionManager,
			tail: options.tail,
			settings: { "display.historyReplayMessages": 40 },
			beforeInit: (_mode, agentSession) => {
				vi.spyOn(agentSession, "getAsyncJobSnapshot").mockImplementation(
					() =>
						({
							running: state.jobs.map(job => ({ status: "running", label: job.id, startTime: 0, ...job })),
							recent: [],
							delivery: { queued: 0, delivering: false, pendingJobIds: [] },
						}) as never,
				);
				for (const frame of options.frames ?? [jobFrame("running", "frame-marker")]) {
					agentSession.agent.emitExternalEvent(frame);
				}
			},
		});
		const chat = (): string => Bun.stripANSI(session.mode.chatContainer.render(120).join("\n"));
		return {
			session,
			state,
			chat,
			reads: (): number => sessionManager.coldStoreStats().materializations,
			rebuild: (): string => {
				session.mode.rebuildChatFromMessages();
				return chat();
			},
			frame: async (
				frame: Extract<AgentSessionEvent, { type: "tool_execution_update" }>,
				shown: (live: string) => boolean,
			): Promise<void> => {
				session.agentSession.agent.emitExternalEvent(frame);
				await session.until(() => shown(chat()));
			},
			dispose: async (): Promise<void> => {
				await session.dispose();
				await fs.rm(dir, { recursive: true, force: true });
			},
		};
	}

	for (const [where, job] of [
		["after its prompt", promptedJobTurn],
		[
			"past an agent notice inside its turn",
			(sessionManager: SessionManager) => {
				sessionManager.appendMessage(userMsg("JOB-PROMPT"));
				sessionManager.appendCustomMessageEntry("example.notice", "AGENT-NOTICE", true);
				for (const message of backgroundTaskTurn()) sessionManager.appendMessage(message);
			},
		],
		[
			"before a notice that carries an older stamp",
			(sessionManager: SessionManager) => {
				promptedJobTurn(sessionManager);
				const notice = sessionManager.appendCustomMessageEntry("example.notice", "LATE-NOTICE", true);
				sessionManager.updateEntryBody(notice, draft => {
					draft.timestamp = new Date(Date.now() - 600_000).toISOString();
				});
			},
		],
	] as const) {
		it(`keeps a running job's card after the live tail, its call behind the cut ${where}`, async () => {
			const cold = await coldJobSession({ job });
			try {
				const before = cold.reads();
				const live = cold.rebuild();
				const rebuilt = { prompt: live.includes("JOB-PROMPT"), card: live.includes("frame-marker") };
				const reads = cold.reads() - before;
				// The job's frames fill the card, and its last one settles it in place.
				await cold.frame(jobFrame("running", "progress-marker"), chat => chat.includes("progress-marker"));
				const progress = cold.chat().includes("progress-marker");
				await cold.frame(jobFrame("completed", "done-marker"), chat => chat.includes("done-marker"));
				const done = cold.chat().includes("done-marker");
				// Once the job has ended, the next rebuild draws its call only in the history.
				cold.state.jobs = [];
				const ended = cold.rebuild().includes("done-marker");
				expect({ rebuilt, reads, progress, done, ended }).toEqual({
					rebuilt: { prompt: false, card: true },
					reads: 0,
					progress: true,
					done: true,
					ended: false,
				});
			} finally {
				await cold.dispose();
			}
		}, 60_000);
	}

	it("mounts no second card for a running job whose call the live tail parks", async () => {
		const cold = await coldJobSession({ job: () => {}, tail: [userMsg("JOB-PROMPT"), ...backgroundTaskTurn()] });
		try {
			const before = cold.reads();
			const live = cold.rebuild();
			expect({
				cards: live.match(/frame-marker/g)?.length ?? 0,
				parked: cold.session.mode.pendingTools.has("task-bg"),
				reads: cold.reads() - before,
			}).toEqual({ cards: 1, parked: true, reads: 0 });
		} finally {
			await cold.dispose();
		}
	}, 60_000);

	for (const [what, job, row] of [
		["a bash job", { id: "bash-1", type: "bash" }, false],
		["an eval agent's job", { id: "eval-1", type: "task", agentId: "eval-agent", label: "EVAL-AGENT-JOB" }, true],
		["a workpool's job", { id: "pool-1", type: "task", agentId: "pool-3", label: "WORKPOOL-JOB" }, true],
	] as const) {
		it(`reads no record behind the cut while ${what} runs with no frame`, async () => {
			const cold = await coldJobSession({ jobs: [job], frames: [] });
			try {
				const before = cold.reads();
				const live = cold.rebuild();
				expect({ row: live.includes("Background job running"), reads: cold.reads() - before }).toEqual({
					row,
					reads: 0,
				});
			} finally {
				await cold.dispose();
			}
		}, 60_000);
	}

	for (const [which, jobs] of [
		["beside the one its result records", [{ id: "job-1", type: "task", agentId: "Bg" }]],
		["after the one its result records has ended", []],
	] as const) {
		it(`keeps a batch's card updating for the job of its second agent, ${which}`, async () => {
			const cold = await coldJobSession({
				jobs: [...jobs, { id: "job-2", type: "task", agentId: "Bg-2" }],
				frames: [jobFrame("running", "batch-marker", batchDetails("running", "batch-marker"))],
			});
			try {
				const before = cold.reads();
				const live = cold.rebuild();
				const reads = cold.reads() - before;
				await cold.frame(jobFrame("running", "later-marker", batchDetails("running", "later-marker")), chat =>
					chat.includes("later-marker"),
				);
				expect({
					card: live.includes("batch-marker"),
					row: live.includes("Background job running"),
					reads,
					later: cold.chat().includes("later-marker"),
				}).toEqual({ card: true, row: false, reads: 0, later: true });
			} finally {
				await cold.dispose();
			}
		}, 60_000);
	}

	/** A frame of the call `task-bg` that names the job `eval-1`, which a row shows when no frame names it. */
	function evalJobFrame(state: "running" | "completed", marker: string) {
		return jobFrame(state, marker, {
			...backgroundTaskDetails(state, marker),
			async: { state, jobId: "eval-1", type: "task" },
		});
	}
	const EVAL_JOB = { id: "eval-1", type: "task", agentId: "eval-agent", label: "EVAL-AGENT-JOB" } as const;

	for (const [first, state] of [
		["its running frame", "running"],
		["its last frame", "completed"],
	] as const) {
		it(`replaces a running job's row with its card when the job's first frame is ${first}`, async () => {
			const cold = await coldJobSession({ jobs: [EVAL_JOB], frames: [] });
			try {
				const rowBefore = cold.rebuild().includes("EVAL-AGENT-JOB");
				await cold.frame(evalJobFrame(state, "eval-marker"), chat => chat.includes("eval-marker"));
				expect({
					rowBefore,
					row: cold.chat().includes("EVAL-AGENT-JOB"),
					card: cold.chat().includes("eval-marker"),
				}).toEqual({
					rowBefore: true,
					row: false,
					card: true,
				});
			} finally {
				await cold.dispose();
			}
		}, 60_000);
	}

	for (const [ending, cancelled] of [
		["completes with no result delivered, as a job a `wait` consumes does", false],
		["is cancelled", true],
	] as const) {
		it(`takes a running job's row out when the job ${ending}`, async () => {
			const manager = new AsyncJobManager({});
			const done = Promise.withResolvers<string>();
			// A session with no agent id registers no delivery sink, so the job's result reaches no transcript.
			const id = manager.register(
				"task",
				"ROW-JOB",
				({ signal }) =>
					new Promise<string>((resolve, reject) => {
						void done.promise.then(resolve);
						signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
					}),
			);
			const session = await slowTerminalSession(0, {
				asyncJobManager: manager,
				settings: { "display.historyReplayMessages": 40 },
			});
			const chat = (): string => Bun.stripANSI(session.mode.chatContainer.render(120).join("\n"));
			try {
				await settledTranscript(session);
				const rowBefore = chat().includes("Background job running");
				if (cancelled) manager.cancel(id);
				else done.resolve("done");
				await session.until(() => !chat().includes("Background job running"));
				expect({ rowBefore, row: chat().includes("Background job running") }).toEqual({
					rowBefore: true,
					row: false,
				});
			} finally {
				await session.dispose();
				await manager.dispose();
			}
		}, 60_000);
	}

	it("reads no settled frame when it rebuilds, however many the session keeps", async () => {
		const settled = Array.from({ length: 2_000 }, (_, index) => ({
			...jobFrame("completed", `settled-${index}`),
			toolCallId: `task-settled-${index}`,
		}));
		const cold = await coldJobSession({ jobs: [], frames: settled });
		try {
			let frameReads = 0;
			for (const frame of cold.session.agentSession.activeToolExecutionUpdates()) {
				const result = frame.partialResult;
				Object.defineProperty(frame, "partialResult", {
					get: () => {
						frameReads++;
						return result;
					},
				});
			}
			const live = cold.rebuild();
			expect({
				kept: cold.session.agentSession.activeToolExecutionUpdates().length,
				frameReads,
				card: live.includes("settled-"),
			}).toEqual({ kept: 2_000, frameReads: 0, card: false });
		} finally {
			await cold.dispose();
		}
	}, 60_000);

	it("mounts no card for a running frame whose job no longer runs", async () => {
		const cold = await coldJobSession({ jobs: [] });
		try {
			expect(cold.rebuild().includes("frame-marker")).toBe(false);
		} finally {
			await cold.dispose();
		}
	}, 60_000);

	it("finds where a capped replay opens past custom messages, and whether one is presented, keeping no long type in memory and reading none back", async () => {
		/**
		 * A settled replay of 2,000 cold notices of type `customType`: the records it reads back, the records a
		 * search of the stored history for a presented block then reads, and the code units of the notices' types
		 * the cold entries keep in memory.
		 */
		const replay = async (customType: string) => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cold-types-"));
			const sessionManager = await coldHistory(
				dir,
				writer => {
					writer.appendMessage(userMsg(`OLD-PROMPT ${COLD_BODY}`));
					// A session is written to its file once it holds a reply.
					writer.appendMessage(assistantMsg(`OLD-REPLY ${COLD_BODY}`));
					for (let index = 0; index < COLD_TURNS; index++) {
						writer.appendCustomMessageEntry(customType, `NOTICE-${index} ${COLD_BODY}`, true);
					}
				},
				COLD_TURNS,
			);
			const session = await slowTerminalSession(0, {
				sessionManager,
				settings: { "display.historyReplayMessages": 40 },
			});
			try {
				const before = sessionManager.coldStoreStats().materializations;
				await settledTranscript(session);
				const settledAt = sessionManager.coldStoreStats().materializations;
				session.mode.refreshTranscriptPresentation(new Set(["no-such-block"]));
				let keptTypeUnits = 0;
				for (const entry of sessionManager.getEntries()) {
					if (!isColdEntry(entry)) continue;
					const kept: unknown = Object.getOwnPropertyDescriptor(entry, "customType")?.value;
					if (typeof kept === "string") keptTypeUnits += kept.length;
				}
				return {
					reads: settledAt - before,
					presentedReads: sessionManager.coldStoreStats().materializations - settledAt,
					keptTypeUnits,
				};
			} finally {
				await session.dispose();
				await fs.rm(dir, { recursive: true, force: true });
			}
		};
		const short = await replay("n".repeat(12));
		expect({
			long: await replay("n".repeat(100)),
			blob: await replay(`blob:sha256:${"0".repeat(64)}`),
			shortReadsSome: short.reads > 0,
		}).toEqual({
			long: { reads: short.reads, presentedReads: 0, keptTypeUnits: 0 },
			blob: { reads: short.reads, presentedReads: 0, keptTypeUnits: 0 },
			shortReadsSome: true,
		});
	}, 180_000);

	it("keeps the card of a job whose call is 2,000 turns back after a replay of only its capped history", async () => {
		const cold = await coldJobSession({ at: 0 });
		try {
			const before = cold.reads();
			const live = cold.rebuild();
			const reads = cold.reads() - before;
			await settledTranscript(cold.session);
			expect({
				prompt: live.includes("JOB-PROMPT"),
				card: live.includes("frame-marker"),
				reads,
				written: cold.session.terminal.getScrollBuffer().some(row => row.includes("JOB-PROMPT")),
				replayedCard: cold.chat().includes("frame-marker"),
			}).toEqual({ prompt: false, card: true, reads: 0, written: false, replayedCard: true });
		} finally {
			await cold.dispose();
		}
	}, 60_000);

	it("draws a running job's card from its frame whatever an in-place update writes into its stored result", async () => {
		const cold = await coldJobSession({
			jobs: [{ id: "job-2", type: "task", agentId: "Bg-2" }],
			frames: [jobFrame("running", "batch-marker", batchDetails("running", "batch-marker"))],
		});
		try {
			const shown = (live: string) => ({
				card: live.includes("batch-marker"),
				row: live.includes("Background job running"),
			});
			const first = shown(cold.rebuild());
			const sessionManager = cold.session.agentSession.sessionManager;
			const result = sessionManager
				.getBranch()
				.findLast(
					entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === "task-bg",
				);
			if (result === undefined) throw new Error("the job's call has no stored result");
			sessionManager.updateEntryBody(result.id, entry => {
				if (entry.type === "message" && entry.message.role === "toolResult") {
					entry.message.details = backgroundTaskDetails("running", "stored");
				}
			});
			const before = cold.reads();
			const second = shown(cold.rebuild());
			expect({ first, second, reads: cold.reads() - before }).toEqual({
				first: { card: true, row: false },
				second: { card: true, row: false },
				reads: 0,
			});
		} finally {
			await cold.dispose();
		}
	}, 60_000);

	it("dumps every row once after a background job ends with no rebuild since its turn stayed live", async () => {
		const session = await slowTerminalSession(40, { history: [userMsg("JOB-PROMPT"), ...backgroundTaskTurn()] });
		const jobs = vi.spyOn(session.agentSession, "getAsyncJobSnapshot").mockReturnValue({
			running: [{ id: "job-bg", type: "task", status: "running", label: "Bg", startTime: Date.now() }],
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		} as never);
		/** How many times the debug dump writes each marker. */
		const dumped = async (): Promise<Record<string, number>> => {
			const text = Bun.stripANSI((await session.mode.renderCompleteTranscript(100)).join("\n"));
			const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0;
			return {
				prompt: count(/JOB-PROMPT/g),
				first: count(/QUEUED-0\b/g),
				last: count(/QUEUED-39\b/g),
				tail: count(/QUEUED-TAIL/g),
			};
		};
		const once = { prompt: 1, first: 1, last: 1, tail: 1 };
		try {
			await settledTranscript(session);
			const whileRunning = await dumped();
			// The job ends: its card settles in place, and nothing rebuilds the transcript.
			jobs.mockReturnValue({
				running: [],
				recent: [],
				delivery: { queued: 0, delivering: false, pendingJobIds: [] },
			} as never);
			await session.mode.eventController.handleEvent({
				type: "tool_execution_update",
				toolCallId: "task-bg",
				toolName: "task",
				args: { tasks: [{ name: "Bg", agent: "task", task: "background work" }] },
				partialResult: {
					content: [{ type: "text", text: "Background task Bg: done" }],
					details: backgroundTaskDetails("completed", "done"),
				},
			} as AgentSessionEvent);
			expect({ whileRunning, afterEnd: await dumped() }).toEqual({ whileRunning: once, afterEnd: once });
		} finally {
			await session.dispose();
		}
	}, 60_000);

	it("keeps a reply's reaction on its prompt when a compaction splits their turn", async () => {
		/**
		 * The transcript rows around a turn whose reply reacts to its prompt, when the compaction
		 * after it keeps the whole turn or (`split`) only the reply: the live tail then starts at it.
		 */
		const turnRows = async (split: boolean): Promise<string[]> => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
			const test = await createTestSession({ inMemory: true });
			for (let index = 0; index < 30; index++) test.sessionManager.appendMessage(userMsg(`OLD-${index}`));
			const prompt = test.sessionManager.appendMessage(userMsg("PROMPT-SPLIT"));
			const reply = test.sessionManager.appendMessage(assistantMsg("👍 ANSWER-SPLIT"));
			test.sessionManager.appendCompaction("summary", undefined, split ? reply : prompt, 100);
			test.sessionManager.appendMessage(userMsg("AFTER-SPLIT"));
			const terminal = new VirtualTerminal(100, 24);
			const composer = new Composer({ terminal });
			const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, composer);
			vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
			const rows = (): string[] => terminal.getScrollBuffer().map(row => Bun.stripANSI(row).trimEnd());
			try {
				await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
				await mode.renderInitialMessages();
				const deadline = Date.now() + 20_000;
				while (
					Date.now() < deadline &&
					(composer.hasPendingHistoricalReplay() || !rows().some(row => row.includes("AFTER-SPLIT")))
				)
					await terminal.waitForRender();
				return rows().filter(row => /OLD-29|PROMPT-SPLIT|ANSWER-SPLIT|AFTER-SPLIT|👍/.test(row));
			} finally {
				mode.stop();
				await test.cleanup();
			}
		};
		const whole = await turnRows(false);
		// The whole turn in one container: the badge with the prompt, the reply without it.
		expect(whole.filter(row => row.includes("👍") || row.includes("ANSWER-SPLIT"))).toEqual([
			expect.stringMatching(/^\s+👍$/),
			" ANSWER-SPLIT",
		]);
		expect(await turnRows(true)).toEqual(whole);
	}, 60_000);
});
