import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/compaction/labels";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
	IMAGE_ATTACHMENT_TYPE,
	SESSION_AGENT_NOTICE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	renderTranscriptMessages,
	type TranscriptViewOptions,
} from "@oh-my-pi/pi-coding-agent/session/transcript-view";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readText } from "../helpers/ucodingagen8";

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
/** Turns of the long session: enough cold records that one read takes many slices. */
const TURNS = 300;

/** A bare `history://<id>`: user and assistant text whole, calls one line each. */
const BARE: TranscriptViewOptions = {
	budget: Number.POSITIVE_INFINITY,
	detail: { user: "full", assistant: "full", thinking: "omit", call: "normal", result: "omit" },
	turns: undefined,
	window: undefined,
	title: "# Reader (running)",
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"], at: number) {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: at,
	} satisfies AssistantMessage;
}

/** Entries of a session file: each one's parent is the entry before it. */
class SessionFile {
	readonly entries: object[] = [];
	#last: string | null = null;
	#at = Date.parse(TIMESTAMP);

	add(entry: Record<string, unknown> & { id: string }): string {
		this.entries.push({ parentId: this.#last, timestamp: TIMESTAMP, ...entry });
		this.#last = entry.id;
		return entry.id;
	}

	message(id: string, body: Record<string, unknown>): string {
		return this.add({ type: "message", id, message: { timestamp: (this.#at += 1000), ...body } });
	}

	turn(n: number): void {
		this.message(`u${n}`, { role: "user", content: `question ${n} ${BODY}` });
		this.message(
			`a${n}`,
			assistant(
				[
					{ type: "thinking", thinking: `thinking ${n} ${BODY}` },
					{ type: "text", text: `answer ${n} ${BODY}` },
					{ type: "toolCall", id: `call${n}`, name: "bash", arguments: { command: `ls ${n}` } },
				],
				"toolUse",
				this.#at,
			),
		);
		this.message(`r${n}`, {
			role: "toolResult",
			toolCallId: `call${n}`,
			toolName: "bash",
			content: [{ type: "text", text: `result ${n} ${BODY}` }],
			isError: false,
		});
	}

	async write(dir: string, name: string): Promise<string> {
		const file = path.join(dir, name);
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: name,
			timestamp: TIMESTAMP,
			cwd: dir,
		};
		await Bun.write(file, [header, ...this.entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
		return file;
	}
}

/** `turns` turns, then a compaction that keeps only the last one whole. */
function longSession(turns = TURNS): SessionFile {
	const file = new SessionFile();
	for (let n = 1; n <= turns; n++) file.turn(n);
	file.add({
		type: "compaction",
		id: "c1",
		summary: `summary ${BODY}`,
		firstKeptEntryId: `u${turns}`,
		tokensBefore: 100_000,
	});
	file.turn(turns + 1);
	return file;
}

/** Every kind of entry and message a transcript renders, most of them cold behind the compaction at the end. */
function everyKindSession(): SessionFile {
	const file = new SessionFile();
	file.add({ type: "model_change", id: "m1", model: "anthropic/claude-sonnet-4-5" });
	file.add({ type: "thinking_level_change", id: "t1", thinkingLevel: "high" });
	file.message("u1", { role: "user", content: `plain prompt ${BODY}` });
	file.message("a1", assistant([{ type: "text", text: `reply ${BODY}` }], "stop", 1));
	file.add({
		type: "custom_message",
		id: "notice",
		customType: SESSION_AGENT_NOTICE_TYPE,
		content: `companion notice ${BODY}`,
		display: false,
		attribution: "user",
	});
	file.message("u2", { role: "user", content: [{ type: "text", text: `prompt with notice ${BODY}` }] });
	file.message(
		"a2",
		assistant(
			[
				{ type: "thinking", thinking: `reasoning ${BODY}` },
				{ type: "redactedThinking", data: "opaque" },
				{ type: "text", text: `calls ${BODY}` },
				{ type: "toolCall", id: "read1", name: "read", arguments: { path: "src/a.ts:10-20" } },
				{ type: "toolCall", id: "read2", name: "read", arguments: { path: "src/b/c.ts" } },
				{ type: "toolCall", id: "grep1", name: "grep", arguments: { pattern: "TODO" } },
				{ type: "toolCall", id: "bash1", name: "bash", arguments: { command: `echo ${BODY}` } },
			],
			"toolUse",
			2,
		),
	);
	for (const [id, tool, isError] of [
		["read1", "read", false],
		["read2", "read", true],
		["grep1", "grep", false],
		["bash1", "bash", false],
	] as const) {
		file.message(`r-${id}`, {
			role: "toolResult",
			toolCallId: id,
			toolName: tool,
			content: [
				{ type: "text", text: `${tool} output \u001b[31mred\u001b[0m\n${BODY}` },
				{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
			],
			isError,
		});
	}
	file.message("d1", { role: "developer", content: `developer note ${BODY}` });
	file.add({
		type: "custom_message",
		id: "shown",
		customType: "irc:incoming",
		content: `irc message ${BODY}`,
		display: true,
		details: { from: "Peer" },
	});
	file.add({ type: "custom_message", id: "hidden", customType: "hidden-note", content: BODY, display: false });
	file.message("b1", {
		role: "bashExecution",
		command: "git status",
		output: `working tree clean ${BODY}`,
		exitCode: 0,
		cancelled: false,
		truncated: false,
	});
	file.message("p1", {
		role: "pythonExecution",
		code: "print('ok')",
		output: `ok ${BODY}`,
		exitCode: 0,
		cancelled: false,
		truncated: false,
	});
	file.add({ type: "custom", id: "x1", customType: "some-extension-state", data: { big: BODY } });
	file.add({
		type: "compaction",
		id: "c0",
		summary: `first summary ${BODY}`,
		firstKeptEntryId: "u2",
		tokensBefore: 10,
	});
	file.message("a3", assistant([{ type: "text", text: `aborted ${BODY}` }], "aborted", 3));
	file.message("a4", assistant([{ type: "text", text: `failed ${BODY}` }], "error", 4));
	file.message(
		"a5",
		assistant(
			[
				{ type: "text", text: `dangling ${BODY}` },
				{ type: "toolCall", id: "lost", name: "bash", arguments: { command: "sleep 9" } },
			],
			"toolUse",
			5,
		),
	);
	file.add({ type: "branch_summary", id: "bs1", fromId: "a5", summary: `branch summary ${BODY}` });
	for (let n = 1; n <= 6; n++) file.turn(100 + n);
	file.add({
		type: "compaction",
		id: "c1",
		summary: `second summary ${BODY}`,
		firstKeptEntryId: "u106",
		tokensBefore: 20,
	});
	file.turn(107);
	return file;
}

/** A tool result message body. */
function toolResult(id: string, tool: string, text: string): Record<string, unknown> {
	return { role: "toolResult", toolCallId: id, toolName: tool, content: [{ type: "text", text }], isError: false };
}

/** User turns of {@link rangeShapesSession}. */
const RANGE_SHAPES_PROMPTS = 13;

/**
 * A session whose turns hold what a range of turns built back from the leaf must read as the whole build does: a
 * result after the next prompt, a result five turns after its call, a second result of an answered call, a result of
 * no call, a call whose id only an earlier result answers, an interrupted turn, companion notices that pair and that
 * do not, a blank and an image-only prompt, compactions superseded and active, an idle marker, and a new day.
 */
function rangeShapesSession(): SessionFile {
	const file = new SessionFile();
	file.turn(1);
	file.message("u2", { role: "user", content: `second ${BODY}` });
	file.message(
		"a2",
		assistant(
			[
				{ type: "text", text: `three calls ${BODY}` },
				{ type: "toolCall", id: "late", name: "bash", arguments: { command: "sleep 1" } },
				{ type: "toolCall", id: "twice", name: "read", arguments: { path: "src/a.ts" } },
				{ type: "toolCall", id: "far", name: "grep", arguments: { pattern: "far" } },
			],
			"toolUse",
			0,
		),
	);
	file.message("r-twice", toolResult("twice", "read", `first answer ${BODY}`));
	file.message("r-dup-old", toolResult("dup", "bash", `an early result of an id used again ${BODY}`));
	file.message("u3", { role: "user", content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] });
	file.message("r-late", toolResult("late", "bash", `late result ${BODY}`));
	file.message("u-blank", { role: "user", content: "   " });
	file.message("a3", assistant([{ type: "text", text: `after a blank prompt ${BODY}` }], "stop", 0));
	file.message("u4", { role: "user", content: `fourth ${BODY}` });
	file.message(
		"a4",
		assistant(
			[
				{ type: "text", text: `cut off ${BODY}` },
				{ type: "toolCall", id: "cut", name: "bash", arguments: { command: "sleep 99" } },
			],
			"aborted",
			0,
		),
	);
	file.add({ type: "compaction", id: "c-old", summary: `old ${BODY}`, firstKeptEntryId: "u4", tokensBefore: 10 });
	// A run of two companion notices around a hidden note: the first notice opens turn 5, and both render in it.
	file.add({
		type: "custom_message",
		id: "n5a",
		customType: IMAGE_ATTACHMENT_TYPE,
		content: `attachment five ${BODY}`,
		display: false,
		attribution: "user",
	});
	file.add({ type: "custom_message", id: "h5", customType: "hidden-note", content: BODY, display: false });
	file.add({
		type: "custom_message",
		id: "n5b",
		customType: IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
		content: `description five ${BODY}`,
		display: false,
		attribution: "user",
	});
	file.message("u5", { role: "user", content: `fifth ${BODY}` });
	file.message(
		"a5",
		assistant([{ type: "toolCall", id: "dup", name: "bash", arguments: { command: "echo dup" } }], "toolUse", 0),
	);
	file.message("u6", { role: "user", content: `sixth ${BODY}` });
	file.add({ type: "compaction", id: "c-mid", summary: `mid ${BODY}`, firstKeptEntryId: "u6", tokensBefore: 30 });
	file.add({
		type: "custom_message",
		id: "idle6",
		customType: IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
		content: "idle compaction",
		display: true,
		details: { method: "soft", trigger: "idle-timer", tokensBefore: 30 },
	});
	file.message("d6", { role: "developer", content: `developer ${BODY}` });
	file.add({ type: "branch_summary", id: "bs6", fromId: "u6", summary: `branch summary ${BODY}` });
	file.message("u7", { role: "user", content: `seventh ${BODY}`, timestamp: Date.parse("2026-01-03T09:00:00.000Z") });
	file.message("r-far", toolResult("far", "grep", `far result ${BODY}`));
	file.message("r-twice-2", toolResult("twice", "read", `second answer ${BODY}`));
	file.message("r-none", toolResult("nocall", "bash", `result of no call ${BODY}`));
	file.add({
		type: "custom_message",
		id: "n8",
		customType: IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
		content: `notice eight ${BODY}`,
		display: false,
		attribution: "user",
	});
	file.add({
		type: "custom_message",
		id: "s8",
		customType: "irc:incoming",
		content: `shown between ${BODY}`,
		display: true,
		details: { from: "Peer" },
	});
	file.message("u8", { role: "user", content: `eighth ${BODY}` });
	for (let n = 9; n <= RANGE_SHAPES_PROMPTS - 1; n++) file.turn(n);
	file.add({
		type: "compaction",
		id: "c-last",
		summary: `last ${BODY}`,
		firstKeptEntryId: `u${RANGE_SHAPES_PROMPTS - 1}`,
		tokensBefore: 40,
	});
	file.turn(RANGE_SHAPES_PROMPTS);
	return file;
}

/** The option sets a read renders with, ranges of turns aside. */
const VIEWS: readonly TranscriptViewOptions[] = [
	BARE,
	{ ...BARE, detail: "full" },
	{ ...BARE, detail: { thinking: "full", user: "full", assistant: "full", call: "full", result: "full" } },
	{ ...BARE, detail: "brief" },
	{ ...BARE, detail: "normal" },
	{ ...BARE, detail: "omit" },
	{ ...BARE, detail: { thinking: "omit", result: "omit" }, budget: 2000 },
	{ ...BARE, detail: "auto", budget: 500 },
	{ ...BARE, detail: "auto", budget: 12_000 },
	{ ...BARE, detail: "full", budget: 240_000 },
];

/** The text a one-pass read gives now: the transcript built and rendered without a pause. */
function onePassText(session: AgentSession, options = BARE): string {
	const transcript = session.buildTranscriptSessionContext({ keepInFlightToolCalls: true }).messages;
	return renderTranscriptMessages(transcript.length > 0 ? transcript : session.messages, options).text;
}

/** What a read gave: its text, or its error as a string. */
type ReadOutcome = { text: string } | { error: string };

function onePassOutcome(session: AgentSession, options = BARE): ReadOutcome {
	try {
		return { text: onePassText(session, options) };
	} catch (error) {
		return { error: String(error) };
	}
}

/** One event-loop turn through the immediate queue. */
function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Runs `onTurn` once per event-loop turn through the immediate queue until the returned stop is called. */
function everyTurn(onTurn: () => void): () => void {
	let stopped = false;
	const loop = () => {
		if (stopped) return;
		onTurn();
		setImmediate(loop);
	};
	setImmediate(loop);
	return () => {
		stopped = true;
	};
}

describe("a history read of a long session", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	async function start(file: SessionFile): Promise<{ session: AgentSession; manager: SessionManager; dir: string }> {
		const dir = TempDir.createSync("@omp-history-slices-");
		cleanups.push(() => dir.remove());
		const sessionFile = await file.write(dir.path(), "reader.jsonl");
		const manager = await SessionManager.open(sessionFile, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore: true,
		});
		const authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		cleanups.push(() => authStorage.close());
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.autoContinue": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		cleanups.push(() => session.dispose());
		expect(manager.coldStoreStats().coldEntries).toBeGreaterThan(0);
		return { session, manager, dir: dir.path() };
	}

	/**
	 * One read with `interrupt` run in an event-loop turn after it parsed its first record and before it ended; with
	 * `everySlice`, in every such turn. Returns its text or error and how many times `interrupt` ran mid-read.
	 * `writesLimit` is the read's limit for its waits for the session's writes.
	 */
	async function readWith(
		session: AgentSession,
		interrupt: () => unknown,
		everySlice = false,
		view = BARE,
		writesLimit?: AbortSignal,
	): Promise<{ outcome: ReadOutcome; interruptions: number }> {
		const parses = vi.spyOn(ColdEntryStore.prototype, "parse");
		const started = parses.mock.calls.length;
		let reading = true;
		let interruptions = 0;
		const stop = everyTurn(() => {
			if (!reading || parses.mock.calls.length === started || (interruptions > 0 && !everySlice)) return;
			interruptions++;
			void interrupt();
		});
		const outcome = await session.renderTranscript(view, undefined, writesLimit).then(
			text => ({ text }),
			(error: unknown) => ({ error: String(error) }),
		);
		reading = false;
		stop();
		return { outcome, interruptions };
	}

	it("leaves the event loop turns while it parses the cold entries", async () => {
		const { session } = await start(longSession());
		const expected = onePassText(session);
		const parses = vi.spyOn(ColdEntryStore.prototype, "parse");
		const seen: number[] = [];
		const stop = everyTurn(() => seen.push(parses.mock.calls.length));
		const text = await session.renderTranscript(BARE);
		const total = parses.mock.calls.length;
		stop();

		expect(text).toBe(expected);
		expect(total).toBeGreaterThan(TURNS);
		// Turns ran while records were still being parsed: the read did not hold the loop from its first parse to its last.
		expect(seen.filter(count => count > 0 && count < total).length).toBeGreaterThan(1);
	});

	it("gives the text of the moment it started when a message is appended at the tail", async () => {
		const { session, manager } = await start(longSession());
		const before = onePassText(session);
		const { outcome, interruptions } = await readWith(session, () =>
			manager.appendMessage({ role: "user", content: "appended while the read waits", timestamp: Date.now() }),
		);
		expect(interruptions).toBe(1);
		expect(onePassText(session)).not.toBe(before);
		expect(outcome).toEqual({ text: before });
	});

	it("gives the text of the moment it started when the branch is rewound", async () => {
		const { session, manager } = await start(longSession());
		const before = onePassText(session);
		const { outcome, interruptions } = await readWith(session, () => manager.branch(`r${TURNS - 5}`));
		expect(interruptions).toBe(1);
		expect(onePassText(session)).not.toBe(before);
		expect(outcome).toEqual({ text: before });
	});

	it("gives the text of one moment when a compaction lands and the next build takes its cut", async () => {
		const { session, manager } = await start(longSession());
		const before = onePassText(session);
		const { outcome, interruptions } = await readWith(session, () => {
			manager.appendCompaction(`summary while the read waits ${BODY}`, undefined, `u${TURNS + 1}`, 200_000);
			manager.buildSessionContext();
		});
		const after = onePassText(session);
		expect(interruptions).toBe(1);
		expect(after).not.toBe(before);
		expect<ReadOutcome[]>([{ text: before }, { text: after }]).toContainEqual(outcome);
	});

	it("starts over and gives the new text when an entry it reads changes in place", async () => {
		const { session, manager } = await start(longSession());
		const before = onePassText(session);
		const { outcome, interruptions } = await readWith(session, () =>
			manager.updateEntryBody("u2", entry => {
				if (entry.type === "message" && entry.message.role === "user") entry.message.content = "changed in place";
			}),
		);
		const after = onePassText(session);
		expect(interruptions).toBe(1);
		expect(before).not.toContain("changed in place");
		expect(after).toContain("changed in place");
		expect(outcome).toEqual({ text: after });
	});

	it("ends with the text of one moment when an entry it reads changes in every slice", async () => {
		const { session, manager } = await start(longSession());
		let change = 0;
		const { outcome, interruptions } = await readWith(
			session,
			() => {
				// A read that keeps restarting still finishes after the fourth change and fails the count below.
				if (change === 4) return;
				manager.updateEntryBody("u2", entry => {
					if (entry.type === "message" && entry.message.role === "user")
						entry.message.content = `change ${++change}`;
				});
			},
			true,
		);
		// Each sliced start is stopped at its first pause; after the third, the read runs in one pass.
		expect(interruptions).toBe(3);
		expect(outcome).toEqual({ text: onePassText(session) });
		expect("text" in outcome && outcome.text).toContain(`change ${change}`);
	});

	it("gives the text of one moment when the session switches to another file", async () => {
		const { session, dir } = await start(longSession());
		const before = onePassText(session);
		const other = await longSession(20).write(dir, "other.jsonl");
		let switched: Promise<unknown> | undefined;
		const { outcome, interruptions } = await readWith(session, () => {
			switched = session.switchSession(other);
		});
		await switched;
		const after = onePassText(session);
		expect(interruptions).toBe(1);
		expect(after).not.toBe(before);
		expect<ReadOutcome[]>([{ text: before }, { text: after }]).toContainEqual(outcome);
	});

	it("answers as a read after the close does when the session closes while the read waits", async () => {
		const { session } = await start(longSession());
		let closed: Promise<unknown> | undefined;
		const { outcome, interruptions } = await readWith(session, () => {
			closed = session.dispose();
		});
		await closed;
		expect(interruptions).toBe(1);
		expect(outcome).toEqual(onePassOutcome(session));
	});

	it("reads the stored transcript of a session whose close still drains after its older entries' store closed", async () => {
		const { session, manager } = await start(longSession());
		const sessionFile = manager.getSessionFile();
		AgentRegistry.global().register({
			id: "Reader",
			displayName: "task",
			kind: "sub",
			session,
			sessionFile,
			status: "running",
		});
		cleanups.push(() => {
			AgentRegistry.resetGlobalForTests();
			InternalUrlRouter.resetForTests();
		});
		const read = () => InternalUrlRouter.instance().resolve("history://Reader", {});
		const last = "the last question before the close";
		manager.appendMessage({ role: "user", content: last, timestamp: Date.now() });
		const before = (await read()).content;
		expect(before).toContain(last);
		// The close holds in its store drain after it closed the store of older entries and before it lets the
		// entries go, as a busy store holds it for half a minute.
		let storeClosed = false;
		const storeClose = ColdEntryStore.prototype.close;
		vi.spyOn(ColdEntryStore.prototype, "close").mockImplementation(function (this: ColdEntryStore) {
			storeClosed = true;
			return storeClose.apply(this);
		});
		const drained = Promise.withResolvers<void>();
		const drain = FileSessionStorage.prototype.drain;
		vi.spyOn(FileSessionStorage.prototype, "drain").mockImplementation(async function (
			this: FileSessionStorage,
			...args: Parameters<FileSessionStorage["drain"]>
		) {
			if (storeClosed) await drained.promise;
			return drain.apply(this, args);
		});
		const closed = session.dispose();
		for (let turn = 0; turn < 200 && !storeClosed; turn++) await nextTurn();
		expect(storeClosed).toBe(true);

		const during = await read().then(
			resource => ({ text: resource.content, notes: resource.notes }),
			(error: unknown) => ({ error: String(error) }),
		);
		expect(manager.getEntriesView().length).toBeGreaterThan(0);
		drained.resolve();
		await closed;
		expect(during).toEqual({ text: before, notes: ["Source: session file (read-only, closing)"] });
	});

	it("gives the caller a record's parse error after one pass when nothing changed under the read", async () => {
		const { session } = await start(longSession());
		const parse = ColdEntryStore.prototype.parse;
		let broken: number | undefined;
		// The first record the read parses cannot be parsed, at every try.
		vi.spyOn(ColdEntryStore.prototype, "parse").mockImplementation(function (
			this: ColdEntryStore,
			...args: Parameters<ColdEntryStore["parse"]>
		) {
			broken ??= args[0].offset;
			if (args[0].offset === broken) throw new SyntaxError("JSON Parse error: Unexpected EOF");
			return parse.apply(this, args);
		});
		const passes = vi.spyOn(SessionManager.prototype, "transcriptContextWork");
		await expect(session.renderTranscript(BARE)).rejects.toThrow("JSON Parse error: Unexpected EOF");
		expect(passes).toHaveBeenCalledTimes(1);
	});

	it("stops its work at the next slice when the reader aborts", async () => {
		const { session } = await start(longSession());
		const parses = vi.spyOn(ColdEntryStore.prototype, "parse");
		const started = parses.mock.calls.length;
		const controller = new AbortController();
		let atAbort = -1;
		const stop = everyTurn(() => {
			if (atAbort >= 0 || parses.mock.calls.length === started) return;
			atAbort = parses.mock.calls.length;
			controller.abort(new Error("reader stopped"));
		});
		const outcome = await session.renderTranscript(BARE, controller.signal).then(
			text => ({ text }),
			(error: unknown) => ({ error: String(error) }),
		);
		stop();
		const stoppedAt = parses.mock.calls.length;
		onePassText(session);
		const whole = parses.mock.calls.length - stoppedAt;

		expect(outcome).toEqual({ error: "Error: reader stopped" });
		// The abort came mid-read, no record was parsed after it, and the whole read parses many more.
		expect(atAbort).toBeGreaterThan(started);
		expect(stoppedAt).toBe(atAbort);
		expect(stoppedAt - started).toBeLessThan(whole / 2);
		// A reader that aborted before the read starts parses nothing.
		const before = parses.mock.calls.length;
		await expect(session.renderTranscript(BARE, AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone");
		expect(parses.mock.calls.length).toBe(before);
	});

	it("leaves its first wait for the session's writes once its time for them has run out, while a reader without a limit waits on", async () => {
		const { session } = await start(longSession());
		const expected = onePassText(session);
		const writes = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockImplementation(() => writes.promise);
		const parses = vi.spyOn(ColdEntryStore.prototype, "parse");
		const started = parses.mock.calls.length;
		const limit = new AbortController();
		let limited: ReadOutcome | undefined;
		void session.renderTranscript(BARE, undefined, limit.signal).then(
			text => {
				limited = { text };
			},
			(error: unknown) => {
				limited = { error: String(error) };
			},
		);
		const unlimited = session.renderTranscript(BARE);
		await nextTurn();
		expect(limited).toBeUndefined();
		limit.abort(new Error("out of time for the writes"));
		for (let turn = 0; turn < 5 && !limited; turn++) await nextTurn();
		expect(limited).toEqual({ error: "Error: out of time for the writes" });
		expect(parses.mock.calls.length).toBe(started);
		writes.resolve();
		expect(await unlimited).toBe(expected);
	});

	it("builds on once its time for the session's writes has run out while it builds", async () => {
		const { session } = await start(longSession());
		const before = onePassText(session);
		const limit = new AbortController();
		const { outcome, interruptions } = await readWith(
			session,
			() => limit.abort(new Error("out of time for the writes")),
			false,
			BARE,
			limit.signal,
		);
		expect(interruptions).toBe(1);
		expect(outcome).toEqual({ text: before });
	});

	it("leaves the wait for the session's writes at a start over once its time for them has run out", async () => {
		const { session, manager } = await start(longSession());
		// The first wait for the writes ends at once; the start over's wait does not end.
		const writes = Promise.withResolvers<void>();
		let settles = 0;
		vi.spyOn(session, "settleInFlightMessagePersistence").mockImplementation(() =>
			settles++ === 0 ? Promise.resolve() : writes.promise,
		);
		const limit = new AbortController();
		const { outcome, interruptions } = await readWith(
			session,
			() => {
				limit.abort(new Error("out of time for the writes"));
				manager.updateEntryBody("u2", entry => {
					if (entry.type === "message" && entry.message.role === "user")
						entry.message.content = "changed in place";
				});
			},
			false,
			BARE,
			limit.signal,
		);
		expect(interruptions).toBe(1);
		expect(settles).toBe(2);
		expect(outcome).toEqual({ error: "Error: out of time for the writes" });
		writes.resolve();
	});

	it("renders every kind of message as the one-pass read does, for every option", async () => {
		const { session } = await start(everyKindSession());
		const views: TranscriptViewOptions[] = [
			BARE,
			{ ...BARE, detail: "full" },
			{ ...BARE, detail: { thinking: "full", user: "full", assistant: "full", call: "full", result: "full" } },
			{ ...BARE, detail: "brief" },
			{ ...BARE, detail: "normal" },
			{ ...BARE, detail: "omit" },
			{ ...BARE, detail: { thinking: "omit", result: "omit" }, budget: 2000 },
			{ ...BARE, detail: "auto", budget: 500 },
			{ ...BARE, detail: "auto", budget: 12_000 },
			{ ...BARE, turns: -1 },
			{ ...BARE, turns: [2, 4] },
			{ ...BARE, turns: 0 },
		];
		for (const view of views) expect(await session.renderTranscript(view)).toBe(onePassText(session, view));
	});

	describe("a range of turns", () => {
		/** Every single turn from before the first to after the last, and ranges that start, end or lie outside. */
		function ranges(prompts: number): TranscriptViewOptions["turns"][] {
			const picks: TranscriptViewOptions["turns"][] = [];
			for (let turn = -prompts - 1; turn <= prompts + 1; turn++) picks.push(turn);
			picks.push([-3, -1], [-2, -1], [2, 4], [3, -1], [-1, -3], [5, prompts + 3], [-prompts, -1]);
			picks.push([-prompts - 2, -1], [prompts - 1, prompts - 1], [prompts - 4, -6], [2, prompts], [prompts + 2, -1]);
			return picks;
		}

		/** The first turn a range names, counted from the start. */
		const firstTurn = (pick: TranscriptViewOptions["turns"], prompts: number): number => {
			const from = typeof pick === "number" ? pick : pick![0];
			return from < 0 ? prompts + 1 + from : from;
		};

		for (const [name, session, prompts] of [
			["range shapes", rangeShapesSession, RANGE_SHAPES_PROMPTS],
			["every kind", everyKindSession, 9],
		] as const) {
			it(`renders each range of the ${name} session as the whole build does, for every option, without the whole build`, async () => {
				const { session: reader } = await start(session());
				const whole = reader.buildTranscriptSessionContext({ keepInFlightToolCalls: true }).messages;
				expect(whole.filter(message => message.role === "user" && message.content !== "   ").length).toBe(prompts);
				if (name === "range shapes") {
					// The fixture holds what it names: an idle marker folded into its summary, and companion notices whose
					// lines render, so the turn they go to shows.
					expect(whole.some(message => message.role === "compactionSummary" && message.idle)).toBe(true);
					const text = onePassText(reader);
					for (const note of ["attachment five", "description five", "notice eight"]) expect(text).toContain(note);
				}
				const builds = vi.spyOn(SessionManager.prototype, "transcriptContextWork");
				for (const view of VIEWS) {
					for (const turns of ranges(prompts)) {
						const ranged = { ...view, turns };
						builds.mockClear();
						const text = await reader.renderTranscript(ranged);
						expect({ turns, view, text }).toEqual({ turns, view, text: onePassText(reader, ranged) });
						const first = firstTurn(turns, prompts);
						if (first >= 2) expect({ turns, builds: builds.mock.calls.length }).toEqual({ turns, builds: 0 });
					}
				}
			});
		}

		for (const [index, view] of VIEWS.entries()) {
			it(`renders each range of a running session as the whole build does, with the call the run still executes (view ${index + 1})`, async () => {
				const { session: reader } = await start(rangeShapesSession());
				const prompts = RANGE_SHAPES_PROMPTS + 1;
				// The run's prompt and its reply with two calls, one answered and one that still runs; the call "cut" an
				// earlier run left open stays out.
				const prompt = { role: "user", content: `fourteenth ${BODY}`, timestamp: Date.now() } satisfies UserMessage;
				const reply = assistant(
					[
						{ type: "text", text: `a running turn ${BODY}` },
						{ type: "toolCall", id: "done14", name: "read", arguments: { path: "src/done.ts" } },
						{
							type: "toolCall",
							id: "running14",
							name: "bash",
							arguments: { command: "sleep 7 # still running" },
						},
					],
					"toolUse",
					Date.now(),
				);
				const answer = {
					role: "toolResult",
					toolCallId: "done14",
					toolName: "read",
					content: [{ type: "text", text: `done ${BODY}` }],
					isError: false,
					timestamp: Date.now(),
				} satisfies ToolResultMessage;
				reader.agent.state.isStreaming = true;
				try {
					for (const message of [prompt, reply, answer])
						reader.agent.emitExternalEvent({ type: "message_end", message });
					await reader.settleInFlightMessagePersistence();
					const full = onePassText(reader, { ...BARE, detail: "full" });
					expect(full).toContain("fourteenth");
					expect(full).toContain("still running");
					expect(full).not.toContain("sleep 99");
					const builds = vi.spyOn(SessionManager.prototype, "transcriptContextWork");
					for (const turns of ranges(prompts)) {
						const ranged = { ...view, turns };
						builds.mockClear();
						const text = await reader.renderTranscript(ranged);
						expect({ turns, view, text }).toEqual({ turns, view, text: onePassText(reader, ranged) });
						if (firstTurn(turns, prompts) >= 2)
							expect({ turns, builds: builds.mock.calls.length }).toEqual({ turns, builds: 0 });
					}
				} finally {
					reader.agent.state.isStreaming = false;
				}
			});
		}

		it("parses the user messages and the records of the last turns only for a range of the last turns", async () => {
			const { session } = await start(longSession());
			const view: TranscriptViewOptions = { ...BARE, turns: [-2, -1] };
			const expected = onePassText(session, view);
			const parses = vi.spyOn(ColdEntryStore.prototype, "parse");
			const text = await session.renderTranscript(view);
			const ranged = parses.mock.calls.length;
			parses.mockClear();
			await session.renderTranscript(BARE);
			const whole = parses.mock.calls.length;

			expect(text).toBe(expected);
			expect(whole).toBeGreaterThan(2 * TURNS);
			// One record for each cold user message, to count the turns, and a few of the last two turns.
			expect(ranged).toBeLessThanOrEqual(TURNS + 10);
		});

		/** Turns of a session whose ranged read, which parses one record per user message, takes many slices. */
		const RANGE_TURNS = 2000;

		it("gives the text of the moment it started when a message is appended at the tail", async () => {
			const { session, manager } = await start(longSession(RANGE_TURNS));
			const view: TranscriptViewOptions = { ...BARE, turns: [-2, -1] };
			const before = onePassText(session, view);
			const { outcome, interruptions } = await readWith(
				session,
				() =>
					manager.appendMessage({ role: "user", content: "appended while the read waits", timestamp: Date.now() }),
				false,
				view,
			);
			expect(interruptions).toBe(1);
			expect(onePassText(session, view)).not.toBe(before);
			expect(outcome).toEqual({ text: before });
		});

		it("starts over and gives the new text when a user message before the range goes blank in place", async () => {
			const { session, manager } = await start(longSession(RANGE_TURNS));
			const view: TranscriptViewOptions = { ...BARE, turns: [-2, -1] };
			const before = onePassText(session, view);
			const { outcome, interruptions } = await readWith(
				session,
				() =>
					manager.updateEntryBody("u2", entry => {
						if (entry.type === "message" && entry.message.role === "user") entry.message.content = "  ";
					}),
				false,
				view,
			);
			const after = onePassText(session, view);
			expect(interruptions).toBe(1);
			// One user turn fewer: the heading counts one less and the last turns take lower numbers.
			expect(after).not.toBe(before);
			expect(outcome).toEqual({ text: after });
		});

		it("starts over and gives the new text when an entry in the range changes in place", async () => {
			const { session, manager } = await start(longSession(RANGE_TURNS));
			const view: TranscriptViewOptions = { ...BARE, turns: [-2, -1] };
			const { outcome, interruptions } = await readWith(
				session,
				() =>
					manager.updateEntryBody(`u${RANGE_TURNS}`, entry => {
						if (entry.type === "message" && entry.message.role === "user")
							entry.message.content = "changed in place";
					}),
				false,
				view,
			);
			const after = onePassText(session, view);
			expect(interruptions).toBe(1);
			expect(after).toContain("changed in place");
			expect(outcome).toEqual({ text: after });
		});
	});

	describe("read by several readers", () => {
		/** One pass of a read: the display transcript built once. */
		const countPasses = () => vi.spyOn(SessionManager.prototype, "transcriptContextWork");
		const settled = (read: Promise<string>): Promise<ReadOutcome> =>
			read.then(
				text => ({ text }),
				(error: unknown) => ({ error: String(error) }),
			);

		it("gives four reads of one session state at once one pass", async () => {
			const { session } = await start(longSession());
			const expected = onePassText(session);
			const passes = countPasses();
			const texts = await Promise.all([1, 2, 3, 4].map(() => session.renderTranscript(BARE)));
			expect(texts).toEqual([expected, expected, expected, expected]);
			expect(passes).toHaveBeenCalledTimes(1);
		});

		it("gives reads with other options at once each its own text", async () => {
			const { session } = await start(longSession());
			const brief: TranscriptViewOptions = { ...BARE, detail: "brief" };
			const passes = countPasses();
			const [bare, short] = await Promise.all([session.renderTranscript(BARE), session.renderTranscript(brief)]);
			expect(bare).toBe(onePassText(session));
			expect(short).toBe(onePassText(session, brief));
			expect(short).not.toBe(bare);
			expect(passes).toHaveBeenCalledTimes(2);
		});

		it("serves a later read of the same state from the first read's text, and renders again after an append, a change in place or a rewind", async () => {
			const { session, manager } = await start(longSession());
			const passes = countPasses();
			const first = await session.renderTranscript(BARE);
			expect(await session.renderTranscript(BARE)).toBe(first);
			expect(passes).toHaveBeenCalledTimes(1);
			manager.appendMessage({ role: "user", content: "appended after the first read", timestamp: Date.now() });
			const after = await session.renderTranscript(BARE);
			expect(after).toContain("appended after the first read");
			expect(after).toBe(onePassText(session));
			expect(passes).toHaveBeenCalledTimes(2);

			manager.updateEntryBody("u2", entry => {
				if (entry.type === "message" && entry.message.role === "user") entry.message.content = "changed in place";
			});
			const changed = await session.renderTranscript(BARE);
			expect(changed).toContain("changed in place");
			expect(changed).toBe(onePassText(session));
			expect(passes).toHaveBeenCalledTimes(3);

			manager.branch(`r${TURNS - 5}`);
			const rewound = await session.renderTranscript(BARE);
			expect(rewound).not.toContain("appended after the first read");
			expect(rewound).toBe(onePassText(session));
			expect(passes).toHaveBeenCalledTimes(4);
		});

		it("goes on for one reader when the other aborts", async () => {
			const { session } = await start(longSession());
			const expected = onePassText(session);
			const parses = vi.spyOn(ColdEntryStore.prototype, "parse");
			const started = parses.mock.calls.length;
			const passes = countPasses();
			const leaving = new AbortController();
			const stop = everyTurn(() => {
				if (!leaving.signal.aborted && parses.mock.calls.length > started)
					leaving.abort(new Error("reader stopped"));
			});
			const [left, stayed] = await Promise.all([
				settled(session.renderTranscript(BARE, leaving.signal)),
				settled(session.renderTranscript(BARE)),
			]);
			stop();
			expect(left).toEqual({ error: "Error: reader stopped" });
			expect(stayed).toEqual({ text: expected });
			expect(passes).toHaveBeenCalledTimes(1);
		});

		it("stops its work at the next slice when every reader has aborted", async () => {
			const { session } = await start(longSession());
			const parses = vi.spyOn(ColdEntryStore.prototype, "parse");
			const started = parses.mock.calls.length;
			const readers = [new AbortController(), new AbortController()];
			let atAbort = -1;
			const stop = everyTurn(() => {
				if (atAbort >= 0 || parses.mock.calls.length === started) return;
				atAbort = parses.mock.calls.length;
				readers.forEach((reader, index) => reader.abort(new Error(`reader ${index} stopped`)));
			});
			const outcomes = await Promise.all(
				readers.map(reader => settled(session.renderTranscript(BARE, reader.signal))),
			);
			// Turns for the pass to take a slice, if it still took one.
			for (let turn = 0; turn < 5; turn++) await nextTurn();
			stop();
			expect(outcomes).toEqual([{ error: "Error: reader 0 stopped" }, { error: "Error: reader 1 stopped" }]);
			expect(atAbort).toBeGreaterThan(started);
			expect(parses.mock.calls.length).toBe(atAbort);
		});

		it("serves pages and a grep of history://<id> of one state from one pass", async () => {
			const { session, dir } = await start(longSession());
			AgentRegistry.global().register({
				id: "Reader",
				displayName: "task",
				kind: "sub",
				session,
				status: "running",
			});
			cleanups.push(() => {
				AgentRegistry.resetGlobalForTests();
				InternalUrlRouter.resetForTests();
			});
			const tools: ToolSession = {
				cwd: dir,
				hasUI: false,
				getSessionFile: () => path.join(dir, "caller.jsonl"),
				getSessionSpawns: () => "*",
				getArtifactsDir: () => path.join(dir, "artifacts"),
				allocateOutputArtifact: async () => ({
					id: "history-read",
					path: path.join(dir, "artifacts", "history-read.log"),
				}),
				settings: Settings.isolated(),
			};
			const passes = countPasses();
			const first = readText(await new ReadTool(tools).execute("page-first", { path: "history://Reader:1-3" }));
			const last = readText(await new ReadTool(tools).execute("page-last", { path: "history://Reader:-3" }));
			const hits = readText(
				await new GrepTool(tools).execute("grep", { pattern: `question ${TURNS + 1} `, path: "history://Reader" }),
			);
			expect(first).toContain("# Reader (running)");
			expect(last).not.toBe(first);
			expect(hits).toContain(`question ${TURNS + 1} `);
			expect(passes).toHaveBeenCalledTimes(1);
		});
	});
});
