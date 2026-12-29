/**
 * The full-history transcript (`display.collapseCompacted: false`) of a session reopened from its file, whose entries
 * before the compaction's cut are cold, under `display.historyReplayMessages`: a resumed session's first transcript
 * and each clearing rebuild draw only the newest stored turns and read back from the store only those; the debug
 * transcript, export, `/tree` and a resumed session's state keep the whole history; and a running background job whose
 * call lies behind the cap (or the compaction cut) keeps a live card after the transcript, which leaves as the job
 * ends, while a card the transcript holds is sealed once its job ends without a last frame. `omp render` prints the
 * whole history.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { runRenderCommand } from "@oh-my-pi/pi-coding-agent/cli/render-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import type { SessionEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { buildSessionData } from "../src/export/html";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";
import { nativeShell } from "./helpers/native-shell";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";
import { transcriptText } from "./helpers/transcript-text";
import { disableStartupChrome } from "./helpers/Ucodingagen27";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

/** Larger than any value an entry before a compaction's cut keeps in memory. */
const BODY = "x".repeat(512);
const LIVE_TAIL = "LIVE-TAIL";

/** One stored turn: a prompt, a `bash` call with its start marker and result, and a reply (four messages). */
function writeTurn(writer: SessionManager, index: number): void {
	const id = `call-${index}`;
	writer.appendMessage(userMsg(`HISTORY-${index} ${BODY}`));
	writer.appendMessage({
		...assistantMsg(""),
		content: [{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${index}` } }],
		stopReason: "toolUse",
	});
	writer.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: id,
		toolName: "bash",
		startedAt: new Date().toISOString(),
	});
	writer.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: `RESULT-${index} ${BODY}` }],
		isError: false,
		timestamp: Date.now(),
	});
	writer.appendMessage(assistantMsg(`REPLY-${index} ${BODY}`));
}

/** A turn whose `bash` call `toolCallId` returned with background job `jobId` still running (four messages). */
function writeJobTurn(writer: SessionManager, toolCallId: string, jobId: string): void {
	writer.appendMessage(userMsg(`JOB-PROMPT ${toolCallId}`));
	writer.appendMessage({
		...assistantMsg(""),
		content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "sleep 100" } }],
		stopReason: "toolUse",
	});
	writer.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text: "Started in the background" }],
		details: { async: { state: "running", jobId, type: "bash" } },
		isError: false,
		timestamp: Date.now(),
	});
	writer.appendMessage(assistantMsg("JOB-STARTED"));
}

/** Writes `turns` turns on a branch from the leaf, then moves the leaf back, as a rewind there leaves them. */
function abandonTurns(turns: number): (writer: SessionManager) => void {
	return writer => {
		const at = writer.getLeafId();
		if (at === null) throw new Error("the history has no leaf");
		for (let index = 0; index < turns; index++) writeTurn(writer, 1_000 + index);
		writer.branch(at);
	};
}

/** A frame of `bash` call `toolCallId`, whose background job `jobId` is in `state`, its output `marker`. */
function bashFrame(toolCallId: string, jobId: string, state: "running" | "completed", marker: string): AgentEvent {
	return {
		type: "tool_execution_update",
		toolCallId,
		toolName: "bash",
		args: { command: "sleep 100" },
		partialResult: {
			content: [{ type: "text", text: marker }],
			details: { async: { state, jobId, type: "bash" } },
		},
	};
}

/**
 * A frame of a batch's call `batch-call`: its job `job-1` runs agent `Bg`, and agent `Bg-2` runs beside it in a job of
 * its own, as a `task` batch reports its spawns (`details.progress`).
 */
function batchFrame(marker: string): AgentEvent {
	return {
		type: "tool_execution_update",
		toolCallId: "batch-call",
		toolName: "bash",
		args: { command: "sleep 100" },
		partialResult: {
			content: [{ type: "text", text: marker }],
			details: {
				async: { state: "running", jobId: "job-1", type: "bash" },
				progress: [{ id: "Bg" }, { id: "Bg-2" }],
			},
		},
	};
}

/** A job as the session's job snapshot lists it: running unless `status` says otherwise. */
interface RunningJobStub {
	readonly id: string;
	readonly type: string;
	readonly agentId?: string;
	readonly label?: string;
	readonly status?: "running" | "completed" | "failed" | "cancelled";
	readonly endTime?: number;
}

/**
 * Counts each read of `key` on each of `entries`, whether the entry holds it in memory or reads it back; the result
 * returns the counts so far.
 */
function countReads(entries: readonly object[], key: string): () => number[] {
	const counts = entries.map((entry, index) => {
		const descriptor = Object.getOwnPropertyDescriptor(entry, key);
		if (descriptor === undefined) throw new Error(`entry ${index} has no ${key}`);
		const value: unknown = descriptor.value;
		const count = { reads: 0 };
		Object.defineProperty(entry, key, {
			configurable: true,
			enumerable: descriptor.enumerable,
			get() {
				count.reads++;
				return descriptor.get ? descriptor.get.call(this) : value;
			},
		});
		return count;
	});
	return () => counts.map(count => count.reads);
}

/**
 * Resolves once `ready` holds; throws after `timeoutMs`. A frame reaches the transcript through the agent, the
 * session and the controller's serialized dispatch, and a settled job through the job manager's listeners, none of
 * which hands out a promise to await, so the outcome is polled, as `createModeTerminal().waitFor` polls the screen.
 */
async function until(ready: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!ready()) {
		if (Date.now() > deadline) throw new Error("the condition never held");
		await Bun.sleep(5);
	}
}

/** Runs `/debug transcript` on `mode`; the text of the file it wrote, which is removed. */
async function debugTranscript(mode: InteractiveMode): Promise<string> {
	const status = vi.spyOn(mode, "showStatus").mockImplementation(() => {});
	try {
		await mode.handleDebugTranscriptCommand();
		const dumpPath = String(status.mock.calls.at(-1)?.[0] ?? "").match(/^Debug transcript written to:\n(.+)$/)?.[1];
		if (!dumpPath) throw new Error("debug transcript path missing");
		const dump = await Bun.file(dumpPath).text();
		await fs.unlink(dumpPath);
		return dump;
	} finally {
		status.mockRestore();
	}
}

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/**
 * An interactive mode on a text terminal over a session reopened from a file that holds `turns` stored turns before
 * a compaction keeping one prompt, then the live tail, painted as a resumed session's first transcript. `prelude`
 * writes before the turns and `after` after them, `job` writes a job turn before the stored turn at `jobAt` (default:
 * after the last), `tail` writes after the live tail, and `frames` reach the session before it is shown. `running`
 * stands in for the session's job snapshot, and `native` shows the session in a Tern terminal instead.
 */
async function showSession(options: {
	turns: number;
	limit: number;
	collapse?: boolean;
	prelude?: (writer: SessionManager) => void;
	after?: (writer: SessionManager) => void;
	job?: (writer: SessionManager) => void;
	jobAt?: number;
	tail?: (writer: SessionManager) => void;
	jobs?: AsyncJobManager;
	running?: readonly RunningJobStub[];
	frames?: readonly AgentEvent[];
	native?: boolean;
}) {
	const state = beginSettingsTest();
	const agentRoot = TempDir.createSync("@omp-history-cap-");
	delete process.env.OMP_PROFILE;
	delete process.env.PI_PROFILE;
	setAgentDir(agentRoot.path());
	HistoryStorage.close();
	closeSessionIndex();
	await initTheme();
	await Settings.init({
		inMemory: true,
		cwd: agentRoot.path(),
		overrides: {
			"display.collapseCompacted": options.collapse ?? false,
			"display.historyReplayMessages": options.limit,
		},
	});
	const writer = SessionManager.create(agentRoot.path(), agentRoot.join("sessions"));
	options.prelude?.(writer);
	const jobAt = options.jobAt ?? options.turns;
	for (let index = 0; index < options.turns; index++) {
		if (index === jobAt) options.job?.(writer);
		writeTurn(writer, index);
	}
	if (jobAt >= options.turns) options.job?.(writer);
	options.after?.(writer);
	writer.appendMessage(userMsg("KEPT"));
	writer.appendCompaction("summary", undefined, writer.getEntries().at(-1)!.id, 100);
	writer.appendMessage(userMsg(LIVE_TAIL));
	writer.appendMessage(assistantMsg("LIVE-REPLY"));
	options.tail?.(writer);
	await writer.close();
	const sessionFile = writer.getSessionFile();
	if (!sessionFile) throw new Error("the history has no session file");
	const sessionManager = await SessionManager.open(sessionFile, agentRoot.join("sessions"));
	const test = await createTestSession({ sessionManager, asyncJobManager: options.jobs });
	disableStartupChrome(test.session.settings);
	const running = options.running;
	if (running !== undefined) {
		vi.spyOn(test.session, "getAsyncJobSnapshot").mockImplementation(
			() =>
				({
					running: running
						.filter(job => (job.status ?? "running") === "running")
						.map(job => ({ status: "running", label: job.id, startTime: 0, ...job })),
					recent: running
						.filter(job => (job.status ?? "running") !== "running")
						.map(job => ({ label: job.id, startTime: 0, ...job })),
					delivery: { queued: 0, delivering: false, pendingJobIds: [] },
				}) as never,
		);
	}
	const term = createModeTerminal({ columns: 120, rows: 40 });
	const mode = new InteractiveMode(test.session, "test", undefined, undefined, undefined, undefined, term.frame);
	let closed = false;
	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await test.cleanup();
		AgentStorage.close();
		HistoryStorage.close();
		closeSessionIndex();
		closeModelCache();
		restoreSettingsTestState(state);
		__resetDirsFromEnvForTests();
		agentRoot.removeSync();
	};
	closers.push(close);
	for (const frame of options.frames ?? []) {
		test.session.agent.emitExternalEvent(frame);
		if (frame.type === "tool_execution_update") {
			await until(() => test.session.toolExecutionUpdate(frame.toolCallId) !== undefined);
		}
	}
	const tern = options.native ? await nativeShell(mode.shell) : undefined;
	if (!tern) await mode.init({ suppressWelcomeIntro: true });
	await mode.renderInitialMessages({ preserveExistingChat: true });
	const reads = (): number => sessionManager.coldStoreStats().materializations;
	const text = (): string => transcriptText(mode.shell);
	return {
		mode,
		session: test.session,
		sessionManager,
		sessionFile,
		close,
		text,
		/** What the terminal holds, scrollback and screen, once its output has settled. */
		written: async (): Promise<string> => {
			await term.settle();
			return term.text();
		},
		/** The transcript as Tern holds it, in its document's JSON. */
		ternTranscript: (): string => {
			if (!tern) throw new Error("the session is not shown in a Tern terminal");
			return JSON.stringify(tern.surface().main.map(node => tern.tree(node.id)));
		},
		/** Entries of the stored history that are cold. */
		coldEntries: (): number => sessionManager.coldStoreStats().coldEntries,
		/**
		 * A clearing rebuild, as an extension's idle displayed message or a compaction's end makes; the records it read
		 * back. The store caches the last eight records read, so a rebuild's read-backs depend on what read the store
		 * before it (a paint, a pause in the replay): a first rebuild sets that cache, and the count is a second
		 * rebuild's own read-backs, in the same tick.
		 */
		rebuild: (): number => {
			mode.rebuildChatFromMessages();
			const before = reads();
			mode.rebuildChatFromMessages();
			return reads() - before;
		},
		/** Sends `frame` through the session and waits until the transcript shows `marker`. */
		frame: async (frame: AgentEvent, marker: string): Promise<void> => {
			test.session.agent.emitExternalEvent(frame);
			await until(() => text().includes(marker));
		},
	};
}

describe("display.historyReplayMessages", () => {
	it("rebuilds the transcript from the newest stored turns past the cap and reads back only those, however long the history", async () => {
		const small = await showSession({ turns: 30, limit: 20 });
		const smallCold = small.coldEntries();
		const smallReads = small.rebuild();
		const smallText = small.text();
		await small.close();
		const large = await showSession({ turns: 300, limit: 20 });
		const largeCold = large.coldEntries();
		const largeReads = large.rebuild();
		const largeText = large.text();
		await large.close();
		// Twenty messages back from the kept prompt is the prompt of the fifth turn from the end: the transcript opens there.
		expect({
			cold: smallCold >= 100 && largeCold >= 1_000,
			small: { opens: /\bHISTORY-25\b/.test(smallText), before: /\bREPLY-24\b/.test(smallText) },
			large: {
				opens: /\bHISTORY-295\b/.test(largeText),
				before: /\b(HISTORY|RESULT|REPLY)-294\b/.test(largeText),
				first: /\bHISTORY-0\b/.test(largeText),
				tail: largeText.includes(LIVE_TAIL),
			},
			readsSome: smallReads > 0,
			largeReads,
		}).toEqual({
			cold: true,
			small: { opens: true, before: false },
			large: { opens: true, before: false, first: false, tail: true },
			readsSome: true,
			largeReads: smallReads,
		});
	}, 180_000);

	it("gives a Tern terminal the turns before the compaction too, up to the cap", async () => {
		const shown = await showSession({ turns: 10, limit: 8, native: true });
		const transcript = shown.ternTranscript();
		expect({
			opens: /\bHISTORY-8\b/.test(transcript),
			before: /\b(HISTORY|RESULT|REPLY)-7\b/.test(transcript),
			tail: transcript.includes(LIVE_TAIL),
		}).toEqual({ opens: true, before: false, tail: true });
	}, 60_000);

	it("rebuilds the whole history with the cap at 0, reading every stored turn back", async () => {
		const capped = await showSession({ turns: 300, limit: 20 });
		const cappedReads = capped.rebuild();
		await capped.close();
		const whole = await showSession({ turns: 300, limit: 0 });
		const wholeReads = whole.rebuild();
		const wholeText = whole.text();
		await whole.close();
		expect({
			first: /\bHISTORY-0\b/.test(wholeText),
			tail: wholeText.includes(LIVE_TAIL),
			readsEveryTurn: wholeReads >= 300 && wholeReads > cappedReads * 10,
		}).toEqual({ first: true, tail: true, readsEveryTurn: true });
	}, 180_000);

	it("keeps the debug transcript, export, /tree and a resumed session whole under the cap", async () => {
		const shown = await showSession({ turns: 30, limit: 8 });
		shown.rebuild();
		const dump = await debugTranscript(shown.mode);
		const exported = JSON.stringify(buildSessionData(shown.sessionManager).entries);
		let treeNodes = 0;
		const walk = (nodes: readonly SessionTreeNode[]): void => {
			for (const node of nodes) {
				treeNodes++;
				walk(node.children);
			}
		};
		walk(shown.sessionManager.getTree());
		const entries = shown.sessionManager.getEntries().length;
		// A resumed process opens the stored file; a copy keeps the shown session's own hold on it out of the way.
		const copy = path.join(path.dirname(shown.sessionFile), "resumed.jsonl");
		await fs.copyFile(shown.sessionFile, copy);
		const resumed = await SessionManager.open(copy);
		const resumedText = JSON.stringify(resumed.buildSessionContext({ transcript: true }).messages);
		const resumedEntries = resumed.getEntries().length;
		await resumed.close();
		expect({
			shown: /\bHISTORY-0\b/.test(shown.text()),
			dump: { first: /\bHISTORY-0\b/.test(dump), cut: /\bREPLY-23\b/.test(dump), tail: dump.includes(LIVE_TAIL) },
			exported: exported.includes("HISTORY-0 "),
			tree: treeNodes === entries,
			resumed: { first: resumedText.includes("HISTORY-0 "), entries: resumedEntries === entries },
		}).toEqual({
			shown: false,
			dump: { first: true, cut: true, tail: true },
			exported: true,
			tree: true,
			resumed: { first: true, entries: true },
		});
	}, 120_000);

	it("paints a resumed session's first transcript under the cap, as the published replay did", async () => {
		const shown = await showSession({ turns: 30, limit: 20 });
		const text = shown.text();
		expect({
			opens: /\bHISTORY-25\b/.test(text),
			before: /\bREPLY-24\b/.test(text),
			first: /\bHISTORY-0\b/.test(text),
			tail: text.includes(LIVE_TAIL),
		}).toEqual({ opens: true, before: false, first: false, tail: true });
	}, 120_000);

	it("leaves one copy of the prompt the shown history opens at in the terminal after a clearing rebuild", async () => {
		const shown = await showSession({ turns: 30, limit: 20 });
		/** How often the terminal holds each turn's prompt. */
		const prompts = async () => {
			const written = await shown.written();
			const count = (index: number): number => written.match(new RegExp(`HISTORY-${index}\\b`, "g"))?.length ?? 0;
			return { before: count(24), opening: count(25), last: count(29) };
		};
		const painted = await prompts();
		shown.rebuild();
		expect({ painted, rebuilt: await prompts() }).toEqual({
			painted: { before: 0, opening: 1, last: 1 },
			rebuilt: { before: 0, opening: 1, last: 1 },
		});
	}, 120_000);

	it("reports a debug transcript whose read of the stored history fails, writes no file, and writes it on a retry", async () => {
		const shown = await showSession({ turns: 10, limit: 8 });
		const errors = vi.spyOn(shown.mode, "showError").mockImplementation(() => {});
		const status = vi.spyOn(shown.mode, "showStatus").mockImplementation(() => {});
		const writes = vi.spyOn(Bun, "write");
		const build = shown.session.buildTranscriptSessionContext.bind(shown.session);
		// Only the read of the whole history fails, not the one of the part on screen.
		const failing = vi.spyOn(shown.session, "buildTranscriptSessionContext").mockImplementation(options => {
			if (options?.transcriptFromEntryId === undefined) throw new Error("forced history read failure");
			return build(options);
		});
		try {
			await shown.mode.handleDebugTranscriptCommand();
			expect({
				errors: errors.mock.calls.map(([message]) => message),
				status: status.mock.calls,
				files: writes.mock.calls.filter(([target]) => String(target).endsWith("-tmp.txt")),
			}).toEqual({
				errors: ["Failed to write debug transcript: forced history read failure"],
				status: [],
				files: [],
			});
		} finally {
			failing.mockRestore();
			writes.mockRestore();
			status.mockRestore();
		}
		const retried = await debugTranscript(shown.mode);
		expect({ first: /\bHISTORY-0\b/.test(retried), tail: retried.includes(LIVE_TAIL) }).toEqual({
			first: true,
			tail: true,
		});
	}, 60_000);

	it("writes the history of two compactions to the debug transcript in its order, each prompt once", async () => {
		const shown = await showSession({
			turns: 10,
			limit: 8,
			prelude: writer => {
				writer.appendMessage(userMsg("FIRST-PROMPT"));
				writer.appendMessage(assistantMsg("FIRST-REPLY"));
				writer.appendCompaction("first summary", undefined, writer.getEntries().at(-1)!.id, 100);
				writer.appendMessage(userMsg("BETWEEN-PROMPT"));
			},
		});
		const dump = await debugTranscript(shown.mode);
		const markers = ["FIRST-PROMPT", "FIRST-REPLY", "BETWEEN-PROMPT", "HISTORY-0", "HISTORY-9", "KEPT", LIVE_TAIL];
		const found = [...dump.matchAll(new RegExp(`\\b(?:${markers.join("|")})\\b`, "g"))].map(([marker]) => marker);
		expect(found).toEqual(markers);
	}, 60_000);

	it("reads no tool start marker of a branch a rewind left past the transcript's start, however long that branch", async () => {
		const short = await showSession({ turns: 30, limit: 8, after: abandonTurns(5) });
		const shortReads = short.rebuild();
		await short.close();
		const long = await showSession({ turns: 30, limit: 8, after: abandonTurns(200) });
		const longCold = long.coldEntries();
		const longReads = long.rebuild();
		const longText = long.text();
		await long.close();
		expect({
			cold: longCold >= 800,
			opens: /\bHISTORY-28\b/.test(longText),
			abandoned: /\bHISTORY-1\d{3}\b/.test(longText),
			reads: longReads,
		}).toEqual({ cold: true, opens: true, abandoned: false, reads: shortReads });
	}, 180_000);

	it("reads no tool start marker of a branch a rewind left while the active history is under the cap", async () => {
		const few = await showSession({ turns: 2, limit: 1000, after: abandonTurns(20) });
		const fewReads = few.rebuild();
		await few.close();
		const many = await showSession({ turns: 2, limit: 1000, after: abandonTurns(200) });
		const manyCold = many.coldEntries();
		const manyReads = many.rebuild();
		const manyText = many.text();
		await many.close();
		expect({
			cold: manyCold >= 800,
			first: /\bHISTORY-0\b/.test(manyText),
			abandoned: /\bHISTORY-1\d{3}\b/.test(manyText),
			reads: manyReads,
		}).toEqual({ cold: true, first: true, abandoned: false, reads: fewReads });
	}, 180_000);

	it("passes the older mode changes before the transcript's start without reading one back", async () => {
		/** Writes `count` mode changes whose names are too long to keep in memory, then one back to no mode. */
		const modes = (count: number) => (writer: SessionManager) => {
			for (let index = 0; index < count; index++) writer.appendModeChange(`mode-${index}-${"m".repeat(80)}`);
			writer.appendModeChange("none");
		};
		const few = await showSession({ turns: 30, limit: 8, prelude: modes(2) });
		const fewReads = few.rebuild();
		await few.close();
		const many = await showSession({ turns: 30, limit: 8, prelude: modes(100) });
		const manyReads = many.rebuild();
		await many.close();
		expect({ reads: manyReads }).toEqual({ reads: fewReads });
	}, 180_000);

	it("finds where a capped transcript opens without reading back the agent notices it passes", async () => {
		/** The reads of each notice's body in a rebuild under `limit`, and whether the transcript shows the notices' prompt and the turn before it. */
		const noticeReads = async (limit: number) => {
			const shown = await showSession({
				turns: 4,
				limit,
				after: writer => {
					writer.appendMessage(userMsg("NOTICE-PROMPT"));
					// The cap falls among forty agent notices of one turn: the transcript opens at the turn's prompt.
					for (let index = 0; index < 40; index++) {
						writer.appendCustomMessageEntry("example.notice", `NOTICE-${index} ${BODY}`, true);
					}
				},
			});
			const notices = shown.sessionManager.getBranch().filter(entry => entry.type === "custom_message");
			const reads = countReads(notices, "content");
			shown.rebuild();
			const text = shown.text();
			const result = {
				notices: notices.length,
				reads: reads(),
				prompt: text.includes("NOTICE-PROMPT"),
				before: /\bHISTORY-3\b/.test(text),
			};
			await shown.close();
			return result;
		};
		const whole = await noticeReads(0);
		const capped = await noticeReads(20);
		expect({
			capped,
			readsSome: whole.reads.every(reads => reads > 0),
			// The search for the start passes the oldest notice and never reaches the newest.
			oldestAsNewest: capped.reads[0] === capped.reads[39],
		}).toEqual({
			capped: { notices: 40, reads: whole.reads, prompt: true, before: false },
			readsSome: true,
			oldestAsNewest: true,
		});
	}, 180_000);

	it("finds where a capped transcript opens past custom messages of any type, keeping no long type in memory and reading none back", async () => {
		/** The records a rebuild over 200 cold notices of type `customType` reads back, and the type units they keep. */
		const replay = async (customType: string) => {
			const shown = await showSession({
				turns: 2,
				limit: 40,
				after: writer => {
					for (let index = 0; index < 200; index++) {
						writer.appendCustomMessageEntry(customType, `NOTICE-${index} ${BODY}`, true);
					}
				},
			});
			const reads = shown.rebuild();
			let keptTypeUnits = 0;
			for (const entry of shown.sessionManager.getEntries()) {
				if (entry.type !== "custom_message") continue;
				const kept: unknown = Object.getOwnPropertyDescriptor(entry, "customType")?.value;
				if (typeof kept === "string") keptTypeUnits += kept.length;
			}
			await shown.close();
			return { reads, keptTypeUnits };
		};
		const short = await replay("n".repeat(12));
		expect({
			long: await replay("n".repeat(100)),
			blob: await replay(`blob:sha256:${"0".repeat(64)}`),
			shortReadsSome: short.reads > 0,
		}).toEqual({
			long: { reads: short.reads, keptTypeUnits: 0 },
			blob: { reads: short.reads, keptTypeUnits: 0 },
			shortReadsSome: true,
		});
	}, 180_000);
});

describe("a running background job's card after the transcript", () => {
	/**
	 * A job manager with one job, which `end` settles: done, consumed by a `wait`, or cancelled. A job that
	 * `ignoresAbort` runs on after a cancel until `end` or `dispose` lets it finish.
	 */
	function bashJob(type: "bash" | "task" = "bash", label = "STRIP-JOB", options: { ignoresAbort?: boolean } = {}) {
		const jobs = new AsyncJobManager({});
		const done = Promise.withResolvers<string>();
		const id = jobs.register(type, label, ({ signal }) => {
			const run = Promise.withResolvers<string>();
			void done.promise.then(run.resolve);
			if (!options.ignoresAbort) {
				signal.addEventListener("abort", () => run.reject(new Error("cancelled")), { once: true });
			}
			return run.promise;
		});
		const settled = async (): Promise<void> => {
			await jobs.getJob(id)?.promise.catch(() => {});
		};
		const end = async (how: "end" | "wait" | "cancel"): Promise<void> => {
			if (how === "cancel") jobs.cancel(id);
			if (how === "wait") jobs.watchJobs([id]);
			if (how !== "cancel" || options.ignoresAbort) done.resolve("done");
			await settled();
			if (how === "wait") jobs.consumeJobResults([id]);
		};
		const dispose = async (): Promise<void> => {
			done.resolve("done");
			await jobs.dispose();
		};
		return { jobs, id, end, dispose };
	}

	for (const how of ["end", "wait", "cancel"] as const) {
		it(`keeps the card of a job whose call is behind the cap live from its frames, reading no stored entry, and takes it out on ${how}`, async () => {
			const job = bashJob();
			try {
				const shown = await showSession({
					turns: 30,
					limit: 8,
					jobs: job.jobs,
					jobAt: 0,
					job: writer => writeJobTurn(writer, "strip-call", job.id),
					frames: [bashFrame("strip-call", job.id, "running", "FRAME-ONE")],
				});
				const reads = shown.rebuild();
				const rebuilt = shown.text();
				await shown.frame(bashFrame("strip-call", job.id, "running", "FRAME-TWO"), "FRAME-TWO");
				const parked = shown.mode.pendingTools.has("strip-call");
				await job.end(how);
				await until(() => !shown.text().includes("FRAME-TWO"));
				const readsAfterEnd = shown.rebuild();
				expect({
					card: rebuilt.includes("FRAME-ONE"),
					call: rebuilt.includes("JOB-PROMPT"),
					parked,
					left: shown.text().includes("FRAME-"),
					reads: readsAfterEnd,
				}).toEqual({ card: true, call: false, parked: true, left: false, reads });
			} finally {
				await job.dispose();
			}
		}, 60_000);

		it(`shows one row for a running job with no frame, and takes it out on ${how}`, async () => {
			const job = bashJob("task", "ROW-JOB");
			try {
				const shown = await showSession({ turns: 10, limit: 8, jobs: job.jobs });
				shown.rebuild();
				const row = shown.text();
				await job.end(how);
				await until(() => !shown.text().includes("Background job running"));
				expect({ row: row.includes("Background job running") && row.includes("ROW-JOB") }).toEqual({ row: true });
			} finally {
				await job.dispose();
			}
		}, 60_000);
	}

	for (const [what, running] of [
		["a bash job", { id: "job-1", type: "bash" }],
		["an eval agent's job", { id: "eval-1", type: "task", agentId: "eval-agent" }],
		["a workpool's job", { id: "pool-1", type: "task", agentId: "pool-3" }],
	] as const) {
		it(`reads back no more stored entries for ${what} that runs with no frame than without the job`, async () => {
			const jobs: RunningJobStub[] = [running];
			const shown = await showSession({
				turns: 30,
				limit: 8,
				running: jobs,
				jobAt: 0,
				job: writer => writeJobTurn(writer, "frameless-call", "job-1"),
			});
			const reads = shown.rebuild();
			const row = shown.text().includes("Background job running");
			jobs.length = 0;
			expect({ row, reads }).toEqual({ row: true, reads: shown.rebuild() });
		}, 60_000);
	}

	it("puts the card of a job's first frame in place of its row", async () => {
		const job = bashJob();
		try {
			const shown = await showSession({ turns: 10, limit: 8, jobs: job.jobs });
			shown.rebuild();
			const rowBefore = shown.text().includes("Background job running");
			await shown.frame(bashFrame("strip-call", job.id, "running", "FIRST-FRAME"), "FIRST-FRAME");
			expect({ rowBefore, row: shown.text().includes("Background job running") }).toEqual({
				rowBefore: true,
				row: false,
			});
		} finally {
			await job.end("end");
			await job.dispose();
		}
	}, 60_000);

	it("keeps the transcript's own card for a running call inside the replayed window, and mounts no second", async () => {
		const job = bashJob();
		try {
			const shown = await showSession({
				turns: 10,
				limit: 8,
				jobs: job.jobs,
				tail: writer => writeJobTurn(writer, "tail-call", job.id),
				frames: [bashFrame("tail-call", job.id, "running", "TAIL-FRAME")],
			});
			const reads = shown.rebuild();
			const rebuilt = shown.text();
			await shown.frame(bashFrame("tail-call", job.id, "running", "TAIL-LATER"), "TAIL-LATER");
			const parked = shown.mode.pendingTools.has("tail-call");
			const later = shown.text().split("TAIL-LATER").length - 1;
			await job.end("end");
			await until(() => !shown.mode.pendingTools.has("tail-call"));
			expect({
				call: rebuilt.includes("JOB-PROMPT"),
				cards: rebuilt.split("TAIL-FRAME").length - 1,
				parked,
				later,
				reads,
			}).toEqual({ call: true, cards: 1, parked: true, later: 1, reads: shown.rebuild() });
		} finally {
			await job.end("end");
			await job.dispose();
		}
	}, 60_000);

	it("keeps the card of a job whose call is behind the compaction cut in the collapsed view", async () => {
		const job = bashJob();
		try {
			const shown = await showSession({
				turns: 10,
				limit: 8,
				collapse: true,
				jobs: job.jobs,
				jobAt: 0,
				job: writer => writeJobTurn(writer, "cut-call", job.id),
				frames: [bashFrame("cut-call", job.id, "running", "CUT-FRAME")],
			});
			shown.rebuild();
			const rebuilt = shown.text();
			expect({ card: rebuilt.includes("CUT-FRAME"), call: rebuilt.includes("JOB-PROMPT") }).toEqual({
				card: true,
				call: false,
			});
		} finally {
			await job.end("end");
			await job.dispose();
		}
	}, 60_000);

	for (const [what, marker] of [
		["card", "STUCK-FRAME"],
		["row", "Background job running"],
	] as const) {
		it(`takes a cancelled job's ${what} out at once, though the job ignores its abort and runs on`, async () => {
			const job = bashJob("bash", "STUCK-JOB", { ignoresAbort: true });
			try {
				const card = what === "card";
				const shown = await showSession({
					turns: 30,
					limit: 8,
					jobs: job.jobs,
					jobAt: 0,
					job: card ? writer => writeJobTurn(writer, "stuck-call", job.id) : undefined,
					frames: card ? [bashFrame("stuck-call", job.id, "running", "STUCK-FRAME")] : [],
				});
				shown.rebuild();
				const before = shown.text().includes(marker);
				job.jobs.cancel(job.id);
				await until(() => !shown.text().includes(marker));
				expect({ before, status: job.jobs.getJob(job.id)?.status }).toEqual({ before: true, status: "cancelled" });
			} finally {
				await job.dispose();
			}
		}, 60_000);
	}

	for (const between of [
		"five newer finished jobs",
		"another job settling",
		"a running frame",
		"a rebuild",
	] as const) {
		it(`shows an abort-ignoring in-window job cancelled at once and still gives its card the final frame, with ${between}`, async () => {
			const job = bashJob("bash", "STUCK-TAIL", { ignoresAbort: true });
			try {
				const shown = await showSession({
					turns: 10,
					limit: 8,
					jobs: job.jobs,
					tail: writer => writeJobTurn(writer, "tail-call", job.id),
					frames: [bashFrame("tail-call", job.id, "running", "TAIL-RUNNING")],
				});
				const finishAnother = async (label: string): Promise<void> => {
					const done = job.jobs.register("bash", label, async () => "done");
					await job.jobs.getJob(done)?.promise;
				};
				// Started after the stuck job: a list of only the five newest settled jobs leaves it out once cancelled.
				if (between === "five newer finished jobs") {
					for (let index = 0; index < 5; index++) await finishAnother(`DONE-${index}`);
				}
				// The status the transcript block draws: the screen text of a bash card carries no word for it.
				const isCancelled = (): boolean => shown.mode.pendingTools.get("tail-call")?.call?.status() === "cancelled";
				const before = isCancelled();
				job.jobs.cancel(job.id);
				await until(isCancelled);
				if (between === "another job settling") await finishAnother("OTHER");
				if (between === "a running frame") {
					await shown.frame(bashFrame("tail-call", job.id, "running", "TAIL-LATER"), "TAIL-LATER");
				}
				if (between === "a rebuild") shown.rebuild();
				const cancelled = isCancelled();
				await shown.frame(bashFrame("tail-call", job.id, "completed", "TAIL-TERMINAL"), "TAIL-TERMINAL");
				expect({ before, cancelled, parked: shown.mode.pendingTools.has("tail-call") }).toEqual({
					before: false,
					cancelled: true,
					parked: false,
				});
			} finally {
				await job.dispose();
			}
		}, 60_000);
	}

	for (const how of ["end", "wait", "cancel"] as const) {
		it(`seals the transcript's own parked card once its job ends with no last frame, and parks it no more, on ${how}`, async () => {
			const job = bashJob();
			try {
				const shown = await showSession({
					turns: 10,
					limit: 8,
					jobs: job.jobs,
					tail: writer => writeJobTurn(writer, "tail-call", job.id),
					frames: [bashFrame("tail-call", job.id, "running", "TAIL-FRAME")],
				});
				shown.rebuild();
				const parked = shown.mode.pendingTools.has("tail-call");
				await job.end(how);
				await until(() => !shown.mode.pendingTools.has("tail-call"));
				// The job's last kept frame still says it runs: a rebuild finds the job gone from the job list.
				shown.rebuild();
				expect({
					parked,
					parkedAfterRebuild: shown.mode.pendingTools.has("tail-call"),
					call: shown.text().includes("JOB-PROMPT"),
				}).toEqual({ parked: true, parkedAfterRebuild: false, call: true });
			} finally {
				await job.dispose();
			}
		}, 60_000);
	}

	it("parks no card for a running frame whose job no longer runs, in the transcript or after it", async () => {
		const shown = await showSession({
			turns: 10,
			limit: 8,
			running: [],
			jobAt: 0,
			job: writer => writeJobTurn(writer, "behind-call", "gone-behind"),
			tail: writer => writeJobTurn(writer, "tail-call", "gone-tail"),
			frames: [
				bashFrame("behind-call", "gone-behind", "running", "BEHIND-FRAME"),
				bashFrame("tail-call", "gone-tail", "running", "TAIL-FRAME"),
			],
		});
		const firstPaint = shown.mode.pendingTools.has("tail-call");
		shown.rebuild();
		expect({
			firstPaint,
			parked: shown.mode.pendingTools.has("tail-call"),
			behind: shown.text().includes("BEHIND-FRAME"),
		}).toEqual({ firstPaint: false, parked: false, behind: false });
	}, 60_000);

	it("draws no row beside a card a streaming rebuild keeps for a returned call behind the cap", async () => {
		const job = bashJob();
		try {
			const shown = await showSession({
				turns: 30,
				limit: 8,
				jobs: job.jobs,
				jobAt: 0,
				job: writer => writeJobTurn(writer, "strip-call", job.id),
				frames: [bashFrame("strip-call", job.id, "running", "FRAME-ONE")],
			});
			shown.rebuild();
			// The call returns with its job still running: the session drops the call's frame, and the card parks.
			shown.session.agent.emitExternalEvent({
				type: "tool_execution_end",
				toolCallId: "strip-call",
				toolName: "bash",
				result: {
					content: [{ type: "text", text: "RETURNED" }],
					details: { async: { state: "running", jobId: job.id, type: "bash" } },
				},
				isError: false,
			});
			const returned = () =>
				shown.session.toolExecutionUpdate("strip-call") === undefined && shown.text().includes("RETURNED");
			await until(returned);
			// A turn streams: the rebuild keeps every live card where it stands.
			Object.defineProperty(shown.session, "isStreaming", { configurable: true, get: () => true });
			try {
				shown.mode.rebuildChatFromMessages();
			} finally {
				Reflect.deleteProperty(shown.session, "isStreaming");
			}
			const text = shown.text();
			expect({
				card: text.includes("RETURNED"),
				parked: shown.mode.pendingTools.has("strip-call"),
				row: text.includes("Background job running"),
			}).toEqual({ card: true, parked: true, row: false });
		} finally {
			await job.dispose();
		}
	}, 60_000);

	for (const [which, running] of [
		[
			"beside the one its frames record",
			[
				{ id: "job-1", type: "task", agentId: "Bg" },
				{ id: "job-2", type: "task", agentId: "Bg-2" },
			],
		],
		["after the one its frames record has ended", [{ id: "job-2", type: "task", agentId: "Bg-2" }]],
	] as const) {
		it(`keeps a batch's card updating for the job of its second agent, reading back no more stored entries than without the job, ${which}`, async () => {
			const jobs: RunningJobStub[] = [...running];
			const shown = await showSession({
				turns: 30,
				limit: 8,
				running: jobs,
				jobAt: 0,
				job: writer => writeJobTurn(writer, "batch-call", "job-1"),
				frames: [batchFrame("BATCH-MARKER")],
			});
			const reads = shown.rebuild();
			const rebuilt = shown.text();
			await shown.frame(batchFrame("LATER-MARKER"), "LATER-MARKER");
			jobs.length = 0;
			expect({
				card: rebuilt.includes("BATCH-MARKER"),
				call: rebuilt.includes("JOB-PROMPT"),
				row: rebuilt.includes("Background job running"),
				reads,
			}).toEqual({ card: true, call: false, row: false, reads: shown.rebuild() });
		}, 60_000);
	}

	it("shows a job's last frame in the card it has behind the cap, and draws neither at the next rebuild", async () => {
		const jobs: RunningJobStub[] = [{ id: "job-1", type: "bash" }];
		const shown = await showSession({
			turns: 30,
			limit: 8,
			running: jobs,
			jobAt: 0,
			job: writer => writeJobTurn(writer, "strip-call", "job-1"),
			frames: [bashFrame("strip-call", "job-1", "running", "FRAME-ONE")],
		});
		const reads = shown.rebuild();
		const rebuilt = shown.text();
		await shown.frame(bashFrame("strip-call", "job-1", "completed", "FRAME-LAST"), "FRAME-LAST");
		const settled = shown.text();
		jobs.length = 0;
		const readsAfterEnd = shown.rebuild();
		expect({
			card: rebuilt.includes("FRAME-ONE"),
			call: rebuilt.includes("JOB-PROMPT"),
			cards: [settled.includes("FRAME-ONE"), settled.split("FRAME-LAST").length - 1],
			left: shown.text().includes("FRAME-"),
			reads: readsAfterEnd,
		}).toEqual({ card: true, call: false, cards: [false, 1], left: false, reads });
	}, 60_000);

	it("puts the card of a job's first frame in place of its row when that frame is its last", async () => {
		const shown = await showSession({
			turns: 10,
			limit: 8,
			running: [{ id: "row-job", type: "bash", label: "ROW-JOB" }],
		});
		shown.rebuild();
		const rowBefore = shown.text().includes("ROW-JOB");
		await shown.frame(bashFrame("row-call", "row-job", "completed", "LAST-FRAME"), "LAST-FRAME");
		expect({ rowBefore, row: shown.text().includes("Background job running") }).toEqual({
			rowBefore: true,
			row: false,
		});
	}, 60_000);

	it("keeps a batch card running through a rebuild while one of its jobs runs and the other was cancelled", async () => {
		const jobs: RunningJobStub[] = [
			{ id: "job-1", type: "task", agentId: "Bg", status: "cancelled" },
			{ id: "job-2", type: "task", agentId: "Bg-2" },
		];
		const shown = await showSession({
			turns: 10,
			limit: 8,
			running: jobs,
			tail: writer => writeJobTurn(writer, "batch-call", "job-1"),
			frames: [batchFrame("BATCH-MARKER")],
		});
		const state = () => ({
			parked: shown.mode.pendingTools.has("batch-call"),
			cancelled: shown.mode.pendingTools.get("batch-call")?.call?.status() === "cancelled",
		});
		shown.rebuild();
		const whileOneRuns = state();
		// The second job also leaves the running list without ending: it was cancelled and ignores its abort too.
		jobs[1] = { ...jobs[1]!, status: "cancelled" };
		shown.rebuild();
		expect({ whileOneRuns, afterBoth: state() }).toEqual({
			whileOneRuns: { parked: true, cancelled: false },
			afterBoth: { parked: true, cancelled: true },
		});
	}, 60_000);

	it("reads no settled frame when it rebuilds, however many the session keeps", async () => {
		const settled = Array.from({ length: 2_000 }, (_, index) =>
			bashFrame(`settled-${index}`, `settled-job-${index}`, "completed", `SETTLED-${index}`),
		);
		const shown = await showSession({
			turns: 10,
			limit: 8,
			running: [{ id: "other-job", type: "bash" }],
			frames: settled,
		});
		let frameReads = 0;
		for (const frame of shown.session.activeToolExecutionUpdates()) {
			const result = frame.partialResult;
			Object.defineProperty(frame, "partialResult", {
				get: () => {
					frameReads++;
					return result;
				},
			});
		}
		shown.rebuild();
		expect({
			kept: shown.session.activeToolExecutionUpdates().length,
			frameReads,
			card: shown.text().includes("SETTLED-"),
		}).toEqual({ kept: 2_000, frameReads: 0, card: false });
	}, 120_000);

	it("draws a running job's card from its frame whatever an in-place update writes into its stored result", async () => {
		const shown = await showSession({
			turns: 10,
			limit: 8,
			running: [{ id: "job-2", type: "task", agentId: "Bg-2" }],
			tail: writer => writeJobTurn(writer, "batch-call", "job-1"),
			frames: [batchFrame("BATCH-MARKER")],
		});
		const state = () => {
			const text = shown.text();
			return {
				card: text.includes("BATCH-MARKER"),
				row: text.includes("Background job running"),
				parked: shown.mode.pendingTools.has("batch-call"),
			};
		};
		shown.rebuild();
		const first = state();
		const isResult = (entry: SessionEntry): boolean =>
			entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "batch-call";
		const result = shown.sessionManager.getBranch().findLast(isResult);
		if (result === undefined) throw new Error("the job's call has no stored result");
		shown.sessionManager.updateEntryBody(result.id, entry => {
			if (entry.type === "message" && entry.message.role === "toolResult") {
				entry.message.details = { async: { state: "running", jobId: "stored-job", type: "bash" } };
			}
		});
		shown.rebuild();
		expect({ first, second: state() }).toEqual({
			first: { card: true, row: false, parked: true },
			second: { card: true, row: false, parked: true },
		});
	}, 60_000);
});

describe("a running background job whose call is far behind the cap", () => {
	it("keeps its old prompt out of the terminal, and reads back no more stored entries after an in-place update of its result", async () => {
		const shown = await showSession({
			turns: 2_000,
			limit: 8,
			running: [{ id: "job-1", type: "task", agentId: "Bg" }],
			jobAt: 0,
			job: writer => writeJobTurn(writer, "batch-call", "job-1"),
			frames: [batchFrame("BATCH-MARKER")],
		});
		const reads = shown.rebuild();
		const result = shown.sessionManager
			.getBranch()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolCallId === "batch-call",
			);
		if (result === undefined) throw new Error("the job's call has no stored result");
		shown.sessionManager.updateEntryBody(result.id, entry => {
			if (entry.type === "message" && entry.message.role === "toolResult") {
				entry.message.details = { async: { state: "running", jobId: "stored-job", type: "bash" } };
			}
		});
		const readsAfterUpdate = shown.rebuild();
		const written = await shown.written();
		expect({
			prompt: written.includes("JOB-PROMPT"),
			card: written.includes("BATCH-MARKER"),
			tail: written.includes(LIVE_TAIL),
			readsAfterUpdate,
		}).toEqual({ prompt: false, card: true, tail: true, readsAfterUpdate: reads });
	}, 120_000);

	it("is in the debug transcript once, while it runs and after it ended with no rebuild since", async () => {
		const jobs: RunningJobStub[] = [{ id: "job-1", type: "bash" }];
		const shown = await showSession({
			turns: 10,
			limit: 8,
			running: jobs,
			jobAt: 0,
			job: writer => writeJobTurn(writer, "strip-call", "job-1"),
			frames: [bashFrame("strip-call", "job-1", "running", "FRAME-ONE")],
		});
		/** How often the debug transcript holds the prompt of the job, of the first and the last turn and of the tail. */
		const dumped = async () => {
			const dump = await debugTranscript(shown.mode);
			const count = (marker: string): number => dump.match(new RegExp(`${marker}\\b`, "g"))?.length ?? 0;
			return ["JOB-PROMPT", "HISTORY-0", "HISTORY-9", LIVE_TAIL].map(count);
		};
		const whileRunning = await dumped();
		jobs.length = 0;
		await shown.frame(bashFrame("strip-call", "job-1", "completed", "FRAME-LAST"), "FRAME-LAST");
		expect({ whileRunning, afterEnd: await dumped() }).toEqual({
			whileRunning: [1, 1, 1, 1],
			afterEnd: [1, 1, 1, 1],
		});
	}, 60_000);
});

describe("omp render under display.historyReplayMessages", () => {
	it("prints every stored turn, also those the live chat's limit leaves out", async () => {
		const shown = await showSession({ turns: 12, limit: 8 });
		const live = shown.text();
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		let code: number;
		let printed: string;
		try {
			code = await runRenderCommand({ session: shown.sessionFile, plain: true, width: 120, height: 40 });
			printed = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
		} finally {
			stdout.mockRestore();
		}
		const turns = Array.from({ length: 12 }, (_, index) => index);
		const missing = (text: string) => turns.filter(index => !new RegExp(`\\bHISTORY-${index}\\b`).test(text));
		expect({ code, live: missing(live), printed: missing(printed), tail: printed.includes(LIVE_TAIL) }).toEqual({
			code: 0,
			live: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
			printed: [],
			tail: true,
		});
	}, 60_000);
});
