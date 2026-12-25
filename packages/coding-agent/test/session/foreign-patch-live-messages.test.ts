/**
 * Another process that writes this session's journal (the previous process of a resumed session, still holding the
 * file lease) patches entries this session holds: an elide pass replaces a custom message's content, the text of a
 * reply whose abandoned tool call the context strips, the text of a reply cut at its length limit, and the text of a
 * failed reply the context leaves out and carries on the message before it. This session's next write takes the
 * patch in, as a reload of the journal does. The live messages hold copies of those entries (a custom message is
 * built anew from its entry, a stripped, cut or failed reply goes out as a copy), so the session updates those copies
 * in place in that write, a run going or not: the run's own messages follow, and its requests after that write carry
 * the patch. A note this session sent and stored itself is such a copy too. Nothing is added, dropped or moved: the
 * leaf stays this session's, the other process's own turn (a side branch) stays out of the conversation, a message
 * only the live context holds stays as it is (also one of the same kind and time as a patched note), and a run that
 * failed keeps its failed reply as its outcome. A patch that changes which replies the context replays (a retry's
 * recovery leaves a failed reply out) gives the live messages the context's shape: when idle, once the write that
 * took it in returns; in a run, before its next model call (also the first one of a run started at once after that
 * write); keeping the messages only the live context holds.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../../src/session/session-manager.ts");
const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const ENTRY_PATCHES_MODULE = path.join(import.meta.dir, "../../src/session/entry-patches.ts");

/** A retry saga's recovery of a failed reply: the context leaves the reply out. */
const RECOVERY = {
	kind: "auto-retry",
	status: "recovered",
	attempt: 1,
	recoveredAt: "2026-12-25T00:00:00.000Z",
	recovery: "plain",
	note: "recovered",
};

/** The tool call of the run's own reply in the run that another writer patches mid-run. */
const RUN_CALL: ToolCall = { type: "toolCall", id: "call-run", name: "patching_tool", arguments: {} };

/**
 * A writer that takes no lease (an older omp, an external tool), as a second bun process: it appends an entry patch
 * record holding the patches given on its command line to the journal, after the journal's last entry.
 */
function handWriterScript(): string {
	return [
		'import * as fs from "node:fs";',
		`import { toEntryPatchData } from ${JSON.stringify(ENTRY_PATCHES_MODULE)};`,
		"const [file, patches] = process.argv.slice(2);",
		'const text = fs.readFileSync(file, "utf8");',
		'const last = JSON.parse(text.trimEnd().split("\\n").at(-1));',
		"const record = {",
		'	type: "custom",',
		'	customType: "entry_patch",',
		"	data: toEntryPatchData(JSON.parse(patches)),",
		'	id: crypto.randomUUID().replaceAll("-", "").slice(0, 8),',
		"	parentId: last.id,",
		"	timestamp: new Date().toISOString(),",
		"};",
		'fs.appendFileSync(file, (text.endsWith("\\n") ? "" : "\\n") + JSON.stringify(record) + "\\n");',
	].join("\n");
}

/** A tool call no tool result answers: the context strips it from the reply that made it. */
const ABANDONED_CALL: ToolCall = { type: "toolCall", id: "call-abandoned", name: "read", arguments: {} };

function reply(
	text: string,
	stopReason: AssistantMessage["stopReason"],
	calls: readonly ToolCall[] = [],
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }, ...calls],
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
		...(stopReason === "error" ? { errorMessage: "stream failed" } : {}),
		timestamp: Date.now(),
	};
}

/** The text of every message, custom messages as `<customType>:<text>`, in order. */
function textsOf(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (!("content" in message)) return [];
		const content = message.content;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content.map(part => (part.type === "text" ? part.text : "")).join("")
					: "";
		return message.role === "custom" ? [`${message.customType}:${text}`] : [text];
	});
}

/** The text of the left-out turns the messages carry. */
function carriedTextsOf(messages: readonly AgentMessage[]): string[] {
	return textsOf(messages.flatMap(message => [...(getLeftOutTurns(message) ?? [])]) as AgentMessage[]);
}

/** Each tool call `id` and each result for it the messages hold, in order. */
function callAndResultsOf(messages: readonly AgentMessage[], id: string): string[] {
	return messages.flatMap(message => {
		if (message.role === "assistant") {
			return message.content.flatMap(block => (block.type === "toolCall" && block.id === id ? ["call"] : []));
		}
		return message.role === "toolResult" && message.toolCallId === id ? ["result"] : [];
	});
}

/** The ids of the tool calls the messages' replies hold. */
function toolCallsOf(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message =>
		message.role === "assistant"
			? message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []))
			: [],
	);
}

interface Seeded {
	file: string;
	first: string;
	note: string;
	failed: string;
	cut: string;
	/** The compaction that ends the journal, when there is one. */
	compaction: string;
}

/**
 * A journal holding a prompt and a reply with an abandoned tool call, a custom message (a note), a second prompt
 * whose reply failed (the context leaves it out and the second prompt carries it), and a third prompt whose reply was
 * cut at its length limit. The live context holds the first reply, the note, the second prompt and the cut reply as
 * copies of their entries. With `compacted`, a compaction that keeps all of them ends the journal, and the live
 * context holds its summary first.
 */
async function seed(root: string, options: { compacted?: boolean } = {}): Promise<Seeded> {
	const sessionDir = path.join(root, "sessions");
	fs.mkdirSync(sessionDir, { recursive: true });
	const creator = SessionManager.create(root, sessionDir, new FileSessionStorage());
	await creator.ensureOnDisk();
	const firstPrompt = creator.appendMessage({ role: "user", content: "MARK_FIRST_PROMPT", timestamp: Date.now() });
	const first = creator.appendMessage(reply("ORIGINAL FIRST", "toolUse", [ABANDONED_CALL]));
	const note = creator.appendCustomMessageEntry("note", "ORIGINAL NOTE", true);
	creator.appendMessage({ role: "user", content: "MARK_SECOND_PROMPT", timestamp: Date.now() });
	const failed = creator.appendMessage(reply("ORIGINAL FAILED", "error"));
	creator.appendMessage({ role: "user", content: "MARK_THIRD_PROMPT", timestamp: Date.now() });
	const cut = creator.appendMessage(reply("ORIGINAL CUT", "length"));
	const compaction = options.compacted ? creator.appendCompaction("MARK_SUMMARY", undefined, firstPrompt, 100) : "";
	await creator.flush();
	const file = creator.getSessionFile();
	if (!file) throw new Error("Expected a journal");
	await creator.close();
	return { file, first, note, failed, cut, compaction };
}

/**
 * What the previous process patches: this session's entries, its own note, a retry recovery (with a compaction
 * warning), or a sent note.
 */
type Patching = "ours" | "own" | "retried" | "recovered" | "sent";

/**
 * The previous process, a second bun process holding the session's file lease. On `write` it appends its own turn
 * and its own note, patches what `which` names (the entries named on its command line, or only its own note), and
 * flushes; on `exit` it closes.
 */
function previousProcessScript(): string {
	return [
		'import * as path from "node:path";',
		`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};`,
		`import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};`,
		"const [file, which, first, note, failed, cut, compaction] = process.argv.slice(2);",
		"const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), { suppressBreadcrumb: true, throwIfMissing: true });",
		"manager.claimForWriting();",
		'const report = step => process.stdout.write(JSON.stringify({ step, owns: !manager.isOwnedElsewhere() }) + "\\n");',
		`const abandoned = ${JSON.stringify(ABANDONED_CALL)};`,
		'report("holding");',
		"for await (const line of console) {",
		'	if (line === "write") {',
		'		manager.appendMessage({ role: "user", content: "MARK_FOREIGN_TURN", timestamp: Date.now() });',
		'		const own = manager.appendCustomMessageEntry("note", "FOREIGN NOTE", true);',
		"		const recovery = {",
		'			kind: "auto-retry",',
		'			status: "recovered",',
		"			attempt: 1,",
		"			recoveredAt: new Date().toISOString(),",
		'			recovery: "plain",',
		'			note: "recovered",',
		"		};",
		"		const patches = {",
		'			own: [{ entryId: own, entry: { content: "PATCHED FOREIGN NOTE" } }],',
		"			ours: [",
		'				{ entryId: first, message: { content: [{ type: "text", text: "PATCHED FIRST" }, abandoned] } },',
		'				{ entryId: note, entry: { content: "PATCHED NOTE" } },',
		'				{ entryId: failed, message: { content: [{ type: "text", text: "PATCHED FAILED" }] } },',
		'				{ entryId: cut, message: { content: [{ type: "text", text: "PATCHED CUT" }] } },',
		"			],",
		"			retried: [{ entryId: failed, message: { retryRecovery: recovery } }],",
		"			recovered: [",
		"				{ entryId: failed, message: { retryRecovery: recovery } },",
		'				{ entryId: compaction, entry: { warning: "PATCHED WARNING" } },',
		"			],",
		'			sent: [{ entryId: note, entry: { content: "PATCHED SENT" } }],',
		"		};",
		"		await manager.patchEntries(patches[which]);",
		"		await manager.flush();",
		'		report("written");',
		'	} else if (line === "exit") break;',
		"}",
		"await manager.close();",
	].join("\n");
}

/** Run the previous process until it wrote and exited; `which` says what it patches. */
async function previousProcessWrites(
	root: string,
	seeded: Seeded,
	which: Patching,
	whileHolding: () => Promise<void>,
): Promise<void> {
	const script = path.join(root, "previous-process.ts");
	await Bun.write(script, previousProcessScript());
	const args = [seeded.file, which, seeded.first, seeded.note, seeded.failed, seeded.cut, seeded.compaction];
	// The live environment, so the other process meets this test's session-owner leases.
	const child = Bun.spawn([process.execPath, script, ...args], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	const reader = child.stdout.getReader();
	let buffered = "";
	const nextReport = async (): Promise<unknown> => {
		let newline = buffered.indexOf("\n");
		while (newline === -1) {
			const { done, value } = await reader.read();
			if (done) throw new Error(`The previous process ended early: ${await new Response(child.stderr).text()}`);
			buffered += new TextDecoder().decode(value);
			newline = buffered.indexOf("\n");
		}
		const line = buffered.slice(0, newline);
		buffered = buffered.slice(newline + 1);
		return JSON.parse(line);
	};
	try {
		expect(await nextReport()).toEqual({ step: "holding", owns: true });
		await whileHolding();
		child.stdin.write("write\n");
		child.stdin.flush();
		expect(await nextReport()).toEqual({ step: "written", owns: true });
		child.stdin.write("exit\n");
		child.stdin.end();
		expect(await child.exited).toBe(0);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await child.exited;
	}
}

const ORIGINAL_LIVE = ["MARK_FIRST_PROMPT", "ORIGINAL FIRST", "note:ORIGINAL NOTE", "MARK_SECOND_PROMPT"];
const PATCHED_LIVE = ["MARK_FIRST_PROMPT", "PATCHED FIRST", "note:PATCHED NOTE", "MARK_SECOND_PROMPT"];

describe("a patch the session's previous process made to entries it shares", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		dir = TempDir.createSync("@omp-foreign-patch-");
		authStorage = await AuthStorage.create(dir.join("auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		dir.removeSync();
	});

	/**
	 * This process: the session resumed, live messages restored as a resume does, and `release` to let the session go
	 * (the writer claim it takes).
	 */
	async function resume(
		file: string,
		responses: MockHandler[] = [],
		tools: AgentTool[] = [],
	): Promise<{ session: AgentSession; mock: MockModel; release: () => void }> {
		const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		const release = manager.claimForWriting();
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		agent.replaceMessages(manager.buildSessionContext().messages);
		return { session, mock, release };
	}

	/**
	 * A message only the live context holds, as a plan nudge is: the session never stores it. It has the stored
	 * note's kind and time, so only the entry it stands for tells them apart.
	 */
	function appendLiveOnlyNote(live: AgentSession): void {
		const note = live.messages.find(message => message.role === "custom" && message.customType === "note");
		if (!note) throw new Error("Expected the stored note in the live messages");
		live.agent.appendMessage({
			role: "custom",
			customType: "note",
			content: "MARK_LIVE_ONLY",
			display: false,
			attribution: "agent",
			timestamp: note.timestamp,
		});
	}

	it.each([{ write: "an append" }, { write: "a whole rewrite" }])(
		"updates the live copies of the patched entries in $write that takes it in, on this session's own leaf",
		async ({ write }) => {
			const seeded = await seed(dir.path());
			let resumed: AgentSession | undefined;
			await previousProcessWrites(dir.path(), seeded, "ours", async () => {
				resumed = (await resume(seeded.file)).session;
			});
			const manager = resumed!.sessionManager;
			appendLiveOnlyNote(resumed!);
			const leaf = manager.getLeafId();
			const before = {
				live: textsOf(resumed!.messages),
				carried: carriedTextsOf(resumed!.messages),
				calls: toolCallsOf(resumed!.messages),
			};

			let probe: string | undefined;
			let inTheWrite: string[] | undefined;
			if (write === "an append") {
				probe = manager.appendCustomEntry("probe", {});
				// The append took the patch in synchronously: the copies follow in the same step.
				inTheWrite = textsOf(resumed!.messages);
			} else {
				await manager.rewriteEntries();
			}
			await manager.flush();

			const entries = manager.getEntries();
			expect({
				sameJournal: manager.getSessionFile() === seeded.file,
				journalPatched: (await Bun.file(seeded.file).text()).includes("PATCHED NOTE"),
				before,
				inTheWrite,
				live: textsOf(resumed!.messages),
				carried: carriedTextsOf(resumed!.messages),
				calls: toolCallsOf(resumed!.messages),
				leaf: manager.getLeafId() === (probe ?? leaf),
				probeParent: probe === undefined || entries.find(entry => entry.id === probe)?.parentId === leaf,
				foreignKept: textsOf(entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []))).includes(
					"MARK_FOREIGN_TURN",
				),
			}).toEqual({
				sameJournal: true,
				journalPatched: true,
				before: {
					live: [...ORIGINAL_LIVE, "MARK_THIRD_PROMPT", "ORIGINAL CUT", "note:MARK_LIVE_ONLY"],
					carried: ["ORIGINAL FAILED"],
					calls: [],
				},
				inTheWrite:
					write === "an append"
						? [...PATCHED_LIVE, "MARK_THIRD_PROMPT", "PATCHED CUT", "note:MARK_LIVE_ONLY"]
						: undefined,
				live: [...PATCHED_LIVE, "MARK_THIRD_PROMPT", "PATCHED CUT", "note:MARK_LIVE_ONLY"],
				carried: ["PATCHED FAILED"],
				// The abandoned call stays stripped from the patched reply.
				calls: [],
				leaf: true,
				probeParent: true,
				foreignKept: true,
			});
		},
		60_000,
	);

	it("carries the patch into every request of the next run, keeping a live-only message and the run's own turns", async () => {
		const seeded = await seed(dir.path());
		let resumed: { session: AgentSession; mock: MockModel } | undefined;
		await previousProcessWrites(dir.path(), seeded, "ours", async () => {
			resumed = await resume(seeded.file, [
				{ content: [{ type: "toolCall", id: "call-missing", name: "missing_tool", arguments: {} }] },
				{ content: ["MARK_DONE"] },
			]);
		});
		const { session: live, mock } = resumed!;
		appendLiveOnlyNote(live);
		// The conversions an earlier request kept, by message: an update in place has to drop them.
		convertToLlm(live.messages);

		// The run's first request is prepared after a check of the store took the patch in.
		await live.prompt("MARK_NEXT_PROMPT");
		await live.waitForIdle();

		const requests = [0, 1].map(index => JSON.stringify(mock.calls[index]?.context.messages ?? null));
		const texts = textsOf(live.messages);
		expect({
			calls: mock.calls.length,
			secondRequestCall: callAndResultsOf(mock.calls[1]?.context.messages ?? [], "call-missing"),
			patched: requests.map(request =>
				["PATCHED FIRST", "PATCHED NOTE", "PATCHED FAILED", "PATCHED CUT"].map(text => request.includes(text)),
			),
			stale: requests.map(request =>
				["ORIGINAL FIRST", "ORIGINAL NOTE", "ORIGINAL FAILED", "ORIGINAL CUT"].map(text => request.includes(text)),
			),
			liveOnly: requests.map(request => request.includes("MARK_LIVE_ONLY")),
			livePrefix: texts.slice(0, 8),
			liveEnd: texts.at(-1),
			foreignInLive: texts.includes("MARK_FOREIGN_TURN"),
		}).toEqual({
			calls: 2,
			secondRequestCall: ["call", "result"],
			patched: [
				[true, true, true, true],
				[true, true, true, true],
			],
			stale: [
				[false, false, false, false],
				[false, false, false, false],
			],
			liveOnly: [true, true],
			livePrefix: [...PATCHED_LIVE, "MARK_THIRD_PROMPT", "PATCHED CUT", "note:MARK_LIVE_ONLY", "MARK_NEXT_PROMPT"],
			liveEnd: "MARK_DONE",
			foreignInLive: false,
		});
	}, 60_000);

	it.each([
		{ run: "a prompt", direct: false },
		{ run: "an agent run", direct: true },
	])(
		"updates the live copies when $run that takes the patch in ends with a failed turn, which stays its outcome",
		async ({ direct }) => {
			const seeded = await seed(dir.path());
			let resumed: { session: AgentSession; mock: MockModel } | undefined;
			await previousProcessWrites(dir.path(), seeded, "ours", async () => {
				// The run's only turn fails: its reply is the run's outcome.
				resumed = await resume(seeded.file, [
					{ content: ["MARK_PARTIAL"], stopReason: "error", errorMessage: "boom" },
				]);
			});
			const { session: live, mock } = resumed!;

			if (direct) await live.agent.prompt("MARK_NEXT_PROMPT");
			else await live.prompt("MARK_NEXT_PROMPT");
			await live.agent.waitForIdle();
			await live.waitForIdle();

			const texts = textsOf(live.messages);
			expect({
				calls: mock.calls.length,
				sameJournal: live.sessionManager.getSessionFile() === seeded.file,
				livePrefix: texts.slice(0, 6),
				carried: carriedTextsOf(live.messages),
				foreignInLive: texts.includes("MARK_FOREIGN_TURN"),
				// The run's outcome, as print mode reads it for its exit code.
				outcome: live.getLastAssistantMessage()?.stopReason,
				outcomeText: textsOf([live.getLastAssistantMessage()!]),
			}).toEqual({
				calls: 1,
				sameJournal: true,
				livePrefix: [...PATCHED_LIVE, "MARK_THIRD_PROMPT", "PATCHED CUT"],
				carried: ["PATCHED FAILED"],
				foreignInLive: false,
				outcome: "error",
				outcomeText: ["MARK_PARTIAL"],
			});
		},
		60_000,
	);

	it("leaves the live messages as they are when the patch names only the other process's own entries", async () => {
		const seeded = await seed(dir.path());
		let resumed: AgentSession | undefined;
		await previousProcessWrites(dir.path(), seeded, "own", async () => {
			resumed = (await resume(seeded.file)).session;
		});
		const manager = resumed!.sessionManager;
		const liveBefore = resumed!.messages;
		const textsBefore = textsOf(liveBefore);

		manager.appendCustomEntry("probe", {});
		await manager.flush();

		expect({
			same: resumed!.messages === liveBefore,
			texts: textsOf(resumed!.messages),
			foreignPatched: manager
				.getEntries()
				.some(entry => entry.type === "custom_message" && entry.content === "PATCHED FOREIGN NOTE"),
		}).toEqual({ same: true, texts: textsBefore, foreignPatched: true });
		expect(manager.getSessionFile()).toBe(seeded.file);
	}, 60_000);

	it.each([
		{ send: "an idle send", options: {} },
		{ send: "a next-turn send", options: { deliverAs: "nextTurn" as const } },
		{ send: "a send that starts a turn", options: { triggerTurn: true } },
	])(
		"updates a note this session stored from $send when the process it let the session go to patches it",
		async ({ options }) => {
			const seeded = await seed(dir.path());
			const resumed = await resume(seeded.file, [{ content: ["MARK_SENT_DONE"] }]);
			const { session: live } = resumed;
			const manager = live.sessionManager;
			await live.sendCustomMessage({ customType: "sent", content: "ORIGINAL SENT", display: true }, options);
			await live.waitForIdle();
			await manager.flush();
			const sent = manager
				.getEntries()
				.find(entry => entry.type === "custom_message" && entry.customType === "sent");
			if (!sent) throw new Error("Expected the sent note in the session");
			const before = textsOf(live.messages).filter(text => text.startsWith("sent:"));

			// This process lets the session go; the other one takes it, patches the note and lets it go again.
			resumed.release();
			await previousProcessWrites(dir.path(), { ...seeded, note: sent.id }, "sent", async () => {});
			manager.claimForWriting();
			manager.appendCustomEntry("probe", {});
			const inTheWrite = textsOf(live.messages).filter(text => text.startsWith("sent:"));
			await manager.flush();

			expect({
				sameJournal: manager.getSessionFile() === seeded.file,
				journalPatched: (await Bun.file(seeded.file).text()).includes("PATCHED SENT"),
				before,
				inTheWrite,
			}).toEqual({
				sameJournal: true,
				journalPatched: true,
				before: ["sent:ORIGINAL SENT"],
				inTheWrite: ["sent:PATCHED SENT"],
			});
		},
		60_000,
	);

	it("reshapes the live messages after an idle send takes a retry recovery in, each message once", async () => {
		const seeded = await seed(dir.path(), { compacted: true });
		let resumed: AgentSession | undefined;
		await previousProcessWrites(dir.path(), seeded, "recovered", async () => {
			resumed = (await resume(seeded.file)).session;
		});
		const live = resumed!;
		const manager = live.sessionManager;
		appendLiveOnlyNote(live);
		const leaf = manager.getLeafId();
		const summariesOf = (messages: readonly AgentMessage[]) =>
			messages.flatMap(message => (message.role === "compactionSummary" ? [message.warning ?? null] : []));
		const textsBesideSummaries = (messages: readonly AgentMessage[]) =>
			textsOf(messages.filter(message => message.role !== "compactionSummary"));
		const before = { carried: carriedTextsOf(live.messages), summaries: summariesOf(live.messages) };

		// The send appends its note to the live messages and writes it: that write takes the recovery in.
		await live.sendCustomMessage({ customType: "sent", content: "MARK_SENT", display: false });
		await manager.flush();

		const sent = manager.getEntries().find(entry => entry.type === "custom_message" && entry.customType === "sent");
		expect({
			sameJournal: manager.getSessionFile() === seeded.file,
			before,
			live: textsBesideSummaries(live.messages),
			carried: carriedTextsOf(live.messages),
			summaries: summariesOf(live.messages),
			sentParent: sent?.parentId === leaf,
		}).toEqual({
			sameJournal: true,
			before: { carried: ["ORIGINAL FAILED"], summaries: [null] },
			live: [...ORIGINAL_LIVE, "MARK_THIRD_PROMPT", "ORIGINAL CUT", "note:MARK_LIVE_ONLY", "sent:MARK_SENT"],
			carried: [],
			summaries: ["PATCHED WARNING"],
			sentParent: true,
		});
	}, 60_000);

	it("gives the next run the replay a retry recovery leaves, from its first request on", async () => {
		const seeded = await seed(dir.path());
		let resumed: { session: AgentSession; mock: MockModel } | undefined;
		await previousProcessWrites(dir.path(), seeded, "retried", async () => {
			resumed = await resume(seeded.file, [
				{ content: [{ type: "toolCall", id: "call-missing", name: "missing_tool", arguments: {} }] },
				{ content: ["MARK_DONE"] },
			]);
		});
		const { session: live, mock } = resumed!;
		appendLiveOnlyNote(live);

		await live.prompt("MARK_NEXT_PROMPT");
		await live.waitForIdle();

		const request = (index: number): string => JSON.stringify(mock.calls[index]?.context.messages ?? null);
		const texts = textsOf(live.messages);
		expect({
			calls: mock.calls.length,
			// The first request is prepared after a check of the store took the recovery in.
			failedInFirstRequest: request(0).includes("ORIGINAL FAILED"),
			failedInSecondRequest: request(1).includes("ORIGINAL FAILED"),
			liveOnlyInFirstRequest: request(0).includes("MARK_LIVE_ONLY"),
			// The run's own reply and its result, once each, in order.
			secondRequestCall: callAndResultsOf(mock.calls[1]?.context.messages ?? [], "call-missing"),
			liveOnlyInSecondRequest: request(1).includes("MARK_LIVE_ONLY"),
			livePrefix: texts.slice(0, 8),
			carried: carriedTextsOf(live.messages),
			liveEnd: texts.at(-1),
		}).toEqual({
			calls: 2,
			failedInFirstRequest: false,
			failedInSecondRequest: false,
			liveOnlyInFirstRequest: true,
			secondRequestCall: ["call", "result"],
			liveOnlyInSecondRequest: true,
			livePrefix: [...ORIGINAL_LIVE, "MARK_THIRD_PROMPT", "ORIGINAL CUT", "note:MARK_LIVE_ONLY", "MARK_NEXT_PROMPT"],
			carried: [],
			liveEnd: "MARK_DONE",
		});
	}, 60_000);

	it("replays a retry recovery from the first request of a run started right after the write", async () => {
		const seeded = await seed(dir.path());
		let resumed: { session: AgentSession; mock: MockModel } | undefined;
		await previousProcessWrites(dir.path(), seeded, "retried", async () => {
			resumed = await resume(seeded.file, [{ content: ["MARK_DONE"] }]);
		});
		const { session: live, mock } = resumed!;
		const manager = live.sessionManager;

		// A prompt that shares its persistence key (time and attribution) with a stored one, and not its text.
		const stored = manager
			.getEntries()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					entry.message.content === "MARK_FIRST_PROMPT",
			);
		if (stored?.type !== "message" || stored.message.role !== "user") {
			throw new Error("Expected the stored first prompt");
		}
		// The write takes the recovery in, and the run starts before anything else runs.
		manager.appendCustomEntry("probe", {});
		const run = live.agent.prompt({
			role: "user",
			content: "MARK_SAME_KEY_PROMPT",
			timestamp: stored.message.timestamp,
			...(stored.message.attribution ? { attribution: stored.message.attribution } : {}),
		});
		await run;
		await live.agent.waitForIdle();
		await live.waitForIdle();

		const request = JSON.stringify(mock.calls[0]?.context.messages ?? null);
		expect({
			calls: mock.calls.length,
			failedInFirstRequest: request.includes("ORIGINAL FAILED"),
			cutInFirstRequest: request.includes("ORIGINAL CUT"),
			sameKeyPromptInFirstRequest: request.includes("MARK_SAME_KEY_PROMPT"),
			storedPromptsInFirstRequest: request.split("MARK_FIRST_PROMPT").length - 1,
			carried: carriedTextsOf(live.messages),
			liveEnd: textsOf(live.messages).at(-1),
		}).toEqual({
			calls: 1,
			failedInFirstRequest: false,
			cutInFirstRequest: true,
			sameKeyPromptInFirstRequest: true,
			storedPromptsInFirstRequest: 1,
			carried: [],
			liveEnd: "MARK_DONE",
		});
	}, 60_000);

	it("keeps a failed run's reply as its outcome when an idle write after the run takes a retry recovery of it in", async () => {
		const seeded = await seed(dir.path());
		const script = path.join(dir.path(), "hand-writer.ts");
		await Bun.write(script, handWriterScript());
		const resumed = await resume(seeded.file, [
			{ content: ["MARK_PARTIAL"], stopReason: "error", errorMessage: "boom" },
		]);
		const { session: live } = resumed;
		const manager = live.sessionManager;
		await live.prompt("MARK_NEXT_PROMPT");
		await live.waitForIdle();
		await manager.flush();
		const outcomeBefore = live.getLastAssistantMessage()?.stopReason;
		const partial = manager
			.getEntries()
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant")!;

		// A writer that takes no lease records a retry's recovery of the run's own failed reply, which the context
		// then leaves out; this session's next write takes it in.
		const patches = [{ entryId: partial.id, message: { retryRecovery: RECOVERY } }];
		const child = Bun.spawn([process.execPath, script, seeded.file, JSON.stringify(patches)], {
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		});
		if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
		manager.appendCustomEntry("probe", {});
		await manager.flush();
		await Bun.sleep(0);

		expect({
			sameJournal: manager.getSessionFile() === seeded.file,
			outcomeBefore,
			partialLive: textsOf(live.messages).includes("MARK_PARTIAL"),
			outcome: live.getLastAssistantMessage()?.stopReason,
			outcomeText: textsOf([live.getLastAssistantMessage()!]),
		}).toEqual({
			sameJournal: true,
			outcomeBefore: "error",
			// The context leaves the recovered reply out, and the live messages take that shape.
			partialLive: false,
			outcome: "error",
			outcomeText: ["MARK_PARTIAL"],
		});
	}, 60_000);

	it.each([
		{ also: "alone", recovery: false },
		{ also: "with a retry recovery", recovery: true },
	])(
		"replays the run's own reply as a writer that takes no lease patched it mid-run, once, $also",
		async ({ recovery }) => {
			const seeded = await seed(dir.path());
			const script = path.join(dir.path(), "hand-writer.ts");
			await Bun.write(script, handWriterScript());
			// The session the tool's run belongs to, set once it exists.
			const running: { session?: AgentSession } = {};
			const tool: AgentTool = {
				name: "patching_tool",
				label: "Patch",
				description: "Has a writer that takes no lease patch this run's reply",
				parameters: type({}),
				execute: async () => {
					const manager = running.session!.sessionManager;
					await manager.flush();
					const reply = manager
						.getEntries()
						.find(
							entry =>
								entry.type === "message" &&
								entry.message.role === "assistant" &&
								entry.message.content.some(block => block.type === "toolCall" && block.id === RUN_CALL.id),
						);
					if (!reply) throw new Error("Expected the run's reply in the session");
					const patches = [
						{ entryId: reply.id, message: { content: [{ type: "text", text: "PATCHED RUN REPLY" }, RUN_CALL] } },
						...(recovery ? [{ entryId: seeded.failed, message: { retryRecovery: RECOVERY } }] : []),
					];
					const child = Bun.spawn([process.execPath, script, seeded.file, JSON.stringify(patches)], {
						stdout: "pipe",
						stderr: "pipe",
						env: process.env,
					});
					if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
					return { content: [{ type: "text", text: "patched" }] };
				},
			};
			const resumed = await resume(
				seeded.file,
				[{ content: ["MARK_RUN_REPLY", RUN_CALL] }, { content: ["MARK_DONE"] }],
				[tool],
			);
			running.session = resumed.session;

			await resumed.session.prompt("MARK_NEXT_PROMPT");
			await resumed.session.waitForIdle();

			const messages = resumed.mock.calls[1]?.context.messages ?? [];
			const request = JSON.stringify(messages);
			expect({
				calls: resumed.mock.calls.length,
				journalPatched: (await Bun.file(seeded.file).text()).includes("PATCHED RUN REPLY"),
				patchedInSecondRequest: request.includes("PATCHED RUN REPLY"),
				staleInSecondRequest: request.includes("MARK_RUN_REPLY"),
				// The run's reply and its result, once each, in order.
				secondRequestCall: callAndResultsOf(messages, RUN_CALL.id),
				failedInSecondRequest: request.includes("ORIGINAL FAILED"),
			}).toEqual({
				calls: 2,
				journalPatched: true,
				patchedInSecondRequest: true,
				staleInSecondRequest: false,
				secondRequestCall: ["call", "result"],
				failedInSecondRequest: !recovery,
			});
		},
		60_000,
	);
});
