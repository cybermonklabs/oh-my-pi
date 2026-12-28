/**
 * Another writer patches what decides the replay of this session: a compaction's provider-native history (the payload
 * an Anthropic or OpenAI Responses request replays, whether its tail is exact, whether Claude can read it at all). The
 * next request is the one a reload of the session builds, the messages only the live context holds kept. A reply the
 * running loop holds as its own object, which names no entry because the turn-end link missed its snapshot, is that
 * entry's copy, sent once, with the text another writer patched into it in the same write or a later one. A patch of
 * an entry behind a copy that a Retry made of its carrier, or the copy that marks a reply the context leaves out,
 * reaches that copy. The copies of patched messages kept for that matching last no longer than the run.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns, setLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type EntryPatch, toEntryPatchData } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import {
	type CustomMessage,
	PREWALK_PLAN_MESSAGE_TYPE,
	convertToLlm,
	replaceLiveMessages,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const claude = bundled("anthropic", "claude-opus-5-5");

/** The tool call of the run's own reply, which a tool answers. */
const RUN_CALL: ToolCall = { type: "toolCall", id: "call-run", name: "patching_tool", arguments: {} };

function reply(text: string, timestamp = Date.now()): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: claude.api,
		provider: claude.provider,
		model: claude.id,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp,
	};
}

/** Each message as role and text, a summary with its native payload and history rewrite mark, in order. */
function shapeOf(messages: readonly AgentMessage[]): string[] {
	return messages.map(message => {
		if (message.role === "compactionSummary") {
			return `summary:${message.summary}|${JSON.stringify(message.providerPayload ?? null)}|${message.historyRewriteAt ?? ""}`;
		}
		if (!("content" in message)) return message.role;
		const content = message.content;
		const text =
			typeof content === "string"
				? content
				: content
						.map(part => (part.type === "text" ? part.text : part.type === "toolCall" ? `[${part.id}]` : ""))
						.join("");
		return `${message.role}:${text}`;
	});
}

/** Each tool call `id` and each result for it the request holds, in order. */
function callAndResultsOf(messages: readonly Message[], id: string): string[] {
	return messages.flatMap(message => {
		if (message.role === "assistant") {
			return message.content.flatMap(block => (block.type === "toolCall" && block.id === id ? ["call"] : []));
		}
		return message.role === "toolResult" && message.toolCallId === id ? ["result"] : [];
	});
}

/** How many times `text` occurs in `haystack`. */
function occurrences(haystack: string, text: string): number {
	return haystack.split(text).length - 1;
}

const LIVE_ONLY: CustomMessage = {
	role: "custom",
	customType: "note",
	content: "MARK_LIVE_ONLY",
	display: false,
	attribution: "agent",
	timestamp: Date.now(),
};

describe("a patch another writer made to what decides this session's replay", () => {
	const originalAgentDir = getAgentDir();
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-foreign-replay-"));
		setAgentDir(path.join(tempDir, "agent"));
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	afterAll(async () => {
		authStorage.close();
		setAgentDir(originalAgentDir);
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	/** A new file-backed session in its own directory. */
	function createManager(name: string): SessionManager {
		const cwd = path.join(tempDir, name);
		return SessionManager.create(cwd, path.join(cwd, "sessions"));
	}

	/**
	 * A session on Claude over `sessionManager` whose requests the returned mock answers. With `missLink`, the turn-end
	 * hook gets a copy of each turn's reply in place of the loop's own object, as when the session's event handler had
	 * not recorded the reply's snapshot yet: the loop's own object of every reply names no entry.
	 */
	function startSession(
		sessionManager: SessionManager,
		options: { tools?: AgentTool[]; missLink?: boolean; replyAs?: Model; extensionRunner?: ExtensionRunner } = {},
	): { session: AgentSession; mock: MockModel } {
		const mock = createMockModel({
			handler: { content: ["ok"] },
			...(options.replyAs ? { id: options.replyAs.id, provider: options.replyAs.provider } : {}),
		});
		const agent = new Agent({
			initialState: {
				model: claude,
				systemPrompt: ["Test"],
				tools: options.tools ?? [],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		if (options.missLink) {
			const setOnTurnEnd = agent.setOnTurnEnd.bind(agent);
			vi.spyOn(agent, "setOnTurnEnd").mockImplementation(hook => {
				setOnTurnEnd(
					hook &&
						((messages, signal, context) =>
							hook(messages, signal, context && { ...context, message: structuredClone(context.message) })),
				);
			});
		}
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			extensionRunner: options.extensionRunner,
		});
		sessions.push(session);
		return { session, mock };
	}

	/**
	 * Append, as a writer that takes no lease does, a custom record of `customType` holding `data` to `sessionManager`'s
	 * journal; after this session's own writes reach it, unless `flush` is false.
	 */
	async function recordElsewhere(
		sessionManager: SessionManager,
		customType: string,
		data: unknown,
		flush = true,
	): Promise<void> {
		if (flush) await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile()!;
		const lines = Bun.JSONL.parse(await Bun.file(sessionFile).text()) as { id: string }[];
		const record = {
			type: "custom",
			customType,
			data,
			id: `foreign-${crypto.randomUUID().slice(0, 8)}`,
			parentId: lines.at(-1)!.id,
			timestamp: new Date().toISOString(),
		};
		await fs.appendFile(sessionFile, `${JSON.stringify(record)}\n`);
	}

	/** {@link recordElsewhere} of an entry patch record of `patches`. */
	async function patchElsewhere(sessionManager: SessionManager, patches: EntryPatch[], flush = true): Promise<void> {
		await recordElsewhere(sessionManager, "entry_patch", toEntryPatchData(patches), flush);
	}

	/** The messages a reload of `sessionManager`'s journal builds for Claude, its older entries read. */
	async function reloadedContext(sessionManager: SessionManager): Promise<AgentMessage[]> {
		await sessionManager.flush();
		const file = sessionManager.getSessionFile()!;
		const reopened = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			await reopened.loadHistory();
			return reopened.buildSessionContext({ model: claude }).messages;
		} finally {
			await reopened.close();
		}
	}

	/**
	 * Turns before the compactions that make the journal long enough to resume from its newest compaction on: the cut
	 * falls in a suffix window that starts after half the journal.
	 */
	function appendOlderTurns(sessionManager: SessionManager): void {
		const older = "older turn ".repeat(6 * 1024);
		for (let turn = 0; turn < 64; turn++) {
			sessionManager.appendMessage({ role: "user", content: `${turn}: ${older}`, timestamp: Date.now() });
		}
	}

	/**
	 * A turn, a compaction holding `preserveData` that keeps a prompt and reply on (the prompt stamped a minute before
	 * its entry, so an exact tail and an entry-time tail put the history rewrite at different times), and a turn after
	 * it. With `older`, a turn and an older compaction come first, and the newest compaction summarizes a middle turn.
	 */
	function seed(
		sessionManager: SessionManager,
		preserveData: Record<string, unknown>,
		options: { older?: boolean } = {},
	): { compactionId: string; afterReplyId: string } {
		if (options.older) {
			sessionManager.appendMessage({ role: "user", content: "MARK_FIRST_PROMPT", timestamp: Date.now() });
			sessionManager.appendMessage(reply("MARK_FIRST_REPLY"));
			const midId = sessionManager.appendMessage({
				role: "user",
				content: "MARK_MID_PROMPT",
				timestamp: Date.now(),
			});
			sessionManager.appendCompaction("MARK_OLDER_SUMMARY", "Older work.", midId, 500);
			sessionManager.appendMessage(reply("MARK_MID_REPLY"));
		} else {
			sessionManager.appendMessage({ role: "user", content: "MARK_OLD_PROMPT", timestamp: Date.now() });
			sessionManager.appendMessage(reply("MARK_OLD_REPLY"));
		}
		const keptId = sessionManager.appendMessage({
			role: "user",
			content: "MARK_KEPT_PROMPT",
			timestamp: Date.now() - 60_000,
		});
		sessionManager.appendMessage(reply("MARK_KEPT_REPLY", Date.now() - 59_000));
		const compactionId = sessionManager.appendCompaction("MARK_SUMMARY", "Earlier work.", keptId, 1000, {
			preserveData,
		});
		sessionManager.appendMessage({ role: "user", content: "MARK_AFTER_PROMPT", timestamp: Date.now() });
		const afterReplyId = sessionManager.appendMessage(reply("MARK_AFTER_REPLY"));
		return { compactionId, afterReplyId };
	}

	function anthropicNative(signature: string, exactTail = false): Record<string, unknown> {
		return {
			anthropicCompaction: {
				provider: "anthropic",
				content: "MARK_SUMMARY",
				signature,
				...(exactTail ? { exactTail: true } : {}),
			},
		};
	}

	const OPENAI_NATIVE = {
		openaiRemoteCompaction: {
			provider: "openai",
			replacementHistory: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
				{ type: "compaction", encrypted_content: "opaque-native-state" },
			],
			compactionItem: { type: "compaction", encrypted_content: "opaque-native-state" },
		},
	};

	/**
	 * The second prompt, after another writer patched `compactionId`'s `preserveData` to `patched`, with a message only
	 * the live context holds; then expects that prompt's request and the live messages to be what a reload builds, that
	 * message kept before the prompt.
	 */
	async function expectReloadAfterPatch(
		sessionManager: SessionManager,
		compactionId: string,
		patched: Record<string, unknown> | undefined,
	): Promise<{ sent: string; before: string }> {
		const { session, mock } = startSession(sessionManager);
		await session.prompt("MARK_FIRST_RUN");
		const before = JSON.stringify(mock.calls[0]?.context.messages ?? []);
		session.agent.appendMessage(LIVE_ONLY);
		await patchElsewhere(sessionManager, [{ entryId: compactionId, entry: { preserveData: patched } }]);

		await session.prompt("MARK_SECOND_RUN");

		const reloaded = await reloadedContext(sessionManager);
		const live = shapeOf(session.messages);
		const liveOnly = shapeOf([LIVE_ONLY])[0]!;
		// The request was converted from the reload's messages before the prompt, that message after them.
		const expected = convertToLlm([...reloaded.slice(0, -2), LIVE_ONLY, reloaded.at(-2)!]);
		expect({
			requests: mock.calls.length,
			live: live.filter(line => line !== liveOnly),
			liveOnlyKept: live.indexOf(liveOnly) === live.length - 3,
			request: JSON.stringify(mock.calls[1]?.context.messages ?? []),
		}).toEqual({
			requests: 2,
			live: shapeOf(reloaded),
			liveOnlyKept: true,
			request: JSON.stringify(expected),
		});
		return { sent: JSON.stringify(mock.calls[1]?.context.messages ?? []), before };
	}

	it("sends the native replay payload another writer put in place of the one the summary was built with", async () => {
		const sessionManager = createManager("native-replaced");
		const { compactionId } = seed(sessionManager, anthropicNative("SIG-OLD"));

		const { sent, before } = await expectReloadAfterPatch(sessionManager, compactionId, anthropicNative("SIG-NEW"));

		expect({
			before: before.includes("SIG-OLD"),
			old: sent.includes("SIG-OLD"),
			replacement: sent.includes("SIG-NEW"),
		}).toEqual({ before: true, old: false, replacement: true });
	});

	it("moves the history rewrite to the retained prompt once another writer makes the native tail exact", async () => {
		const sessionManager = createManager("native-exact-tail");
		const { compactionId } = seed(sessionManager, anthropicNative("SIG-TAIL"));
		const summaryAt = async () => {
			const [summary] = await reloadedContext(sessionManager);
			return summary?.role === "compactionSummary" ? summary.historyRewriteAt : undefined;
		};
		const entryTimeTail = await summaryAt();

		await expectReloadAfterPatch(sessionManager, compactionId, anthropicNative("SIG-TAIL", true));

		expect(await summaryAt()).not.toBe(entryTimeTail);
	});

	it("sends a summary without the native replay payload another writer removed", async () => {
		const sessionManager = createManager("native-removed");
		const { compactionId } = seed(sessionManager, anthropicNative("SIG-REMOVED"));

		// The native slot gone (a patch cannot unset a field: it sets the whole `preserveData` without that slot).
		const { sent, before } = await expectReloadAfterPatch(sessionManager, compactionId, { probe: "native removed" });

		expect({ before: before.includes("SIG-REMOVED"), after: sent.includes("SIG-REMOVED") }).toEqual({
			before: true,
			after: false,
		});
	});

	it.each([
		{ read: "read whole", partly: false, closeCreator: false, olderSummary: true },
		// The second manager's first write moves off the file its creator still holds: that leave opens a debt, both
		// summaries cross it and are invalid, so the request sends the turns they cover and neither summary.
		{ read: "read from its newest compaction on", partly: true, closeCreator: false, olderSummary: false },
		{
			read: "read from its newest compaction on after its creator closed",
			partly: true,
			closeCreator: true,
			olderSummary: true,
		},
	])(
		"reads the history behind a compaction another writer gave OpenAI-native history, on a session $read",
		async ({ partly, closeCreator, olderSummary }) => {
			const creator = createManager(
				partly ? `openai-native-partly${closeCreator ? "-closed" : ""}` : "openai-native",
			);
			if (partly) appendOlderTurns(creator);
			const { compactionId } = seed(creator, { probe: "before" }, { older: true });
			let sessionManager = creator;
			if (partly) {
				await creator.flush();
				const file = creator.getSessionFile()!;
				if (closeCreator) await creator.close();
				sessionManager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				sessionManager.claimForWriting();
				expect(sessionManager.isHistoryLoaded()).toBe(false);
			}

			const { sent, before } = await expectReloadAfterPatch(sessionManager, compactionId, OPENAI_NATIVE);

			expect({
				before: before.includes("MARK_MID_PROMPT"),
				after: sent.includes("MARK_MID_PROMPT"),
				olderSummary: sent.includes("MARK_OLDER_SUMMARY"),
				historyLoaded: sessionManager.isHistoryLoaded(),
			}).toEqual({ before: false, after: true, olderSummary, historyLoaded: true });
			// The session's dispose closes its manager last: an older entry cannot be read once the manager closed, and
			// the exit record's read can need one.
			if (partly) await Promise.all(sessions.splice(0).map(session => session.dispose()));
		},
		120_000,
	);

	it("loads the older turns for an idle replay when the patch names only a compaction after the cut", async () => {
		const creator = createManager("idle-partial-replay");
		appendOlderTurns(creator);
		const { compactionId } = seed(creator, { probe: "before" }, { older: true });
		await creator.flush();
		const file = creator.getSessionFile()!;
		await creator.close();
		const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		const { session, mock } = startSession(manager);
		expect(manager.isHistoryLoaded()).toBe(false);
		expect(shapeOf(session.messages).join("\n")).not.toContain("MARK_MID_PROMPT");

		const loadHistory = manager.loadHistory.bind(manager);
		let loading: Promise<void> | undefined;
		vi.spyOn(manager, "loadHistory").mockImplementation(reason => {
			loading = loadHistory(reason);
			return loading;
		});
		await patchElsewhere(manager, [{ entryId: compactionId, entry: { preserveData: OPENAI_NATIVE } }]);
		expect(await manager.takeInForeignWrites()).toBe(true);
		await loading;

		expect(manager.isHistoryLoaded()).toBe(true);
		expect(shapeOf(session.messages).join("\n")).toContain("MARK_MID_PROMPT");
		expect(mock.calls).toHaveLength(0);
	});

	it("keeps the live conversation intact inside a write that queues a full replay", async () => {
		const manager = createManager("pending-replay");
		const { compactionId } = seed(manager, { probe: "before" });
		manager.appendCustomMessage({ ...LIVE_ONLY, content: "NOTE BEFORE REPLAY" });
		const { session } = startSession(manager);
		const note = session.messages.find(
			message => message.role === "custom" && message.content === "NOTE BEFORE REPLAY",
		);
		if (note?.role !== "custom") throw new Error("Expected the live note");
		const stored = manager.getLoadedBranch().findLast(entry => entry.type === "custom_message");
		if (!stored) throw new Error("Expected the stored note");
		await patchElsewhere(manager, [
			{ entryId: compactionId, entry: { preserveData: { probe: "after" } } },
			{ entryId: stored.id, entry: { content: "NOTE AFTER REPLAY" } },
		]);

		let duringTakeIn: typeof note.content | undefined;
		const unsubscribe = manager.onForeignEntryPatches(() => {
			duringTakeIn = note.content;
		});
		try {
			expect(await manager.takeInForeignWrites()).toBe(true);
		} finally {
			unsubscribe();
		}
		expect(duringTakeIn).toBe("NOTE BEFORE REPLAY");
		expect(shapeOf(session.messages).join("\n")).toContain("NOTE AFTER REPLAY");
	});

	it("keeps the live-only contents of an untouched carrier while applying an unrelated patch", async () => {
		const manager = createManager("untouched-carrier");
		seed(manager, {});
		manager.appendMessage({ role: "user", content: "CARRIER PROMPT", timestamp: Date.now() });
		manager.appendMessage({ ...reply("FAILURE OMITTED LIVE"), stopReason: "error", errorMessage: "overloaded" });
		manager.appendMessage({ role: "user", content: "NEXT TURN", timestamp: Date.now() });
		manager.appendMessage(reply("NEXT REPLY"));
		const noteId = manager.appendCustomMessage({ ...LIVE_ONLY, content: "UNRELATED NOTE BEFORE PATCH" });
		const { session, mock } = startSession(manager);
		const carrier = session.messages.find(message => getLeftOutTurns(message)?.length);
		if (!carrier) throw new Error("Expected the carrier of the failed reply");
		// The live conversation has dropped the failure. A context build still carries it.
		setLeftOutTurns(carrier, []);
		await patchElsewhere(manager, [{ entryId: noteId, entry: { content: "UNRELATED NOTE AFTER PATCH" } }]);

		await session.prompt("Continue after the unrelated patch.");
		const sent = JSON.stringify(mock.calls[0]?.context.messages ?? []);
		expect(sent).toContain("UNRELATED NOTE AFTER PATCH");
		expect(sent).not.toContain("FAILURE OMITTED LIVE");
		expect(session.messages).toContain(carrier);
	});

	it("reapplies a reshape when an archive rerender puts back a held copy before conversion", async () => {
		const manager = createManager("returned-request-copy");
		seed(manager, {});
		manager.appendCustomMessage({ ...LIVE_ONLY, content: "FROZEN NOTE BEFORE PATCH" });
		const stored = manager.getLoadedBranch().findLast(entry => entry.type === "custom_message");
		if (!stored) throw new Error("Expected the stored note");
		const { session, mock } = startSession(manager);
		const note = session.messages.find(
			message => message.role === "custom" && message.content === "FROZEN NOTE BEFORE PATCH",
		);
		if (!note) throw new Error("Expected the live note");
		const frozen = Object.freeze(note);
		const render = SessionMaintenance.prototype.renderArchiveForModel;
		let initialScan = true;
		let returnedHeldCopy = false;
		await manager.flush();
		vi.spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			await render.apply(this, args);
			const messages = args[0];
			if (!messages) return;
			if (initialScan) {
				initialScan = false;
				await patchElsewhere(
					manager,
					[{ entryId: stored.id, entry: { content: "FROZEN NOTE AFTER PATCH" } }],
					false,
				);
				manager.appendCustomEntry("probe", {});
				await manager.flush();
			} else if (!returnedHeldCopy) {
				const replacement = messages.find(
					message => message.role === "custom" && message.content === "FROZEN NOTE AFTER PATCH",
				);
				if (!replacement) throw new Error("The first settle did not reshape the loop");
				replaceLiveMessages(
					messages,
					messages.map(message => (message === replacement ? frozen : message)),
				);
				returnedHeldCopy = true;
			}
		});

		await session.prompt("Continue with the patched note.");

		expect(returnedHeldCopy).toBe(true);
		expect(mock.calls).toHaveLength(1);
		const sent = JSON.stringify(mock.calls[0]?.context.messages);
		expect(sent).toContain("FROZEN NOTE AFTER PATCH");
		expect(sent).not.toContain("FROZEN NOTE BEFORE PATCH");
	});

	it("sends the turns a summary stood for once a write of the request's preparation takes in its invalidation", async () => {
		const manager = createManager("invalidated-in-preparation");
		const { compactionId } = seed(manager, {});
		const { session, mock } = startSession(manager);
		const render = SessionMaintenance.prototype.renderArchiveForModel;
		let invalidated = false;
		await manager.flush();
		vi.spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			await render.apply(this, args);
			if (invalidated || !args[0]) return;
			invalidated = true;
			// Another writer's record that the compaction's inputs changed, taken in after the request's take-in by a
			// write of its preparation: no patch names an entry.
			await recordElsewhere(manager, "compaction_invalidated", { compactionIds: [compactionId] }, false);
			manager.appendCustomEntry("probe", {});
			await manager.flush();
		});

		await session.prompt("Continue after the invalidation.");

		const reloaded = await reloadedContext(manager);
		const sent = JSON.stringify(mock.calls[0]?.context.messages ?? []);
		expect({
			invalidated,
			invalid: manager.getInvalidCompactionIds().has(compactionId),
			summary: sent.includes("MARK_SUMMARY"),
			covered: sent.includes("MARK_OLD_PROMPT"),
			request: sent,
			live: shapeOf(session.messages),
		}).toEqual({
			invalidated: true,
			invalid: true,
			summary: false,
			covered: true,
			request: JSON.stringify(convertToLlm(reloaded.slice(0, -1))),
			live: shapeOf(reloaded),
		});
	});

	it.each([
		{ write: "a patch of the compaction alone", text: undefined, second: undefined },
		{ write: "the reply's text patched in the same write", text: "PATCHED RUN REPLY", second: undefined },
		{ write: "a second patch of the reply by a later write", text: "PATCHED RUN REPLY", second: "SECOND RUN REPLY" },
	])(
		"sends a reply the loop holds as its own object once, the turn-end link missed, with $write",
		async ({ text, second }) => {
			const sessionManager = createManager(`untagged-${crypto.randomUUID().slice(0, 6)}`);
			const { compactionId } = seed(sessionManager, { probe: "before" });
			const running: { session?: AgentSession } = {};
			const tool: AgentTool = {
				name: RUN_CALL.name,
				label: "Patch",
				description: "Has a writer that takes no lease patch the session",
				parameters: type({}),
				execute: async () => {
					await sessionManager.flush();
					const stored = sessionManager
						.getEntries()
						.find(
							entry =>
								entry.type === "message" &&
								entry.message.role === "assistant" &&
								entry.message.content.some(block => block.type === "toolCall" && block.id === RUN_CALL.id),
						);
					if (!stored) throw new Error("Expected the run's reply in the session");
					const patchReply = (replyText: string): EntryPatch => ({
						entryId: stored.id,
						message: { content: [{ type: "text", text: replyText }, RUN_CALL] },
					});
					await patchElsewhere(
						sessionManager,
						[
							{ entryId: compactionId, entry: { preserveData: { probe: "after" } } },
							...(text ? [patchReply(text)] : []),
						],
						false,
					);
					if (second) {
						// A write of this session takes the first record in; the request's own take-in takes the second.
						sessionManager.appendCustomEntry("probe", {});
						await sessionManager.flush();
						await patchElsewhere(sessionManager, [patchReply(second)], false);
					}
					return { content: [{ type: "text", text: "patched" }] };
				},
			};
			const { session, mock } = startSession(sessionManager, { tools: [tool], missLink: true });
			running.session = session;
			mock.push({ content: ["MARK_RUN_REPLY", RUN_CALL] });
			mock.push({ content: ["MARK_DONE"] });

			await session.prompt("MARK_RUN_PROMPT");
			await session.waitForIdle();

			const messages = mock.calls[1]?.context.messages ?? [];
			const sent = JSON.stringify(messages);
			const expectedText = second ?? text ?? "MARK_RUN_REPLY";
			const compaction = sessionManager.getEntry(compactionId);
			expect({
				requests: mock.calls.length,
				replayed: compaction?.type === "compaction" ? compaction.preserveData : undefined,
				sent: occurrences(sent, expectedText),
				stale: ["MARK_RUN_REPLY", "PATCHED RUN REPLY", "SECOND RUN REPLY"]
					.filter(stale => stale !== expectedText)
					.map(stale => occurrences(sent, stale)),
				callAndResult: callAndResultsOf(messages, RUN_CALL.id),
			}).toEqual({
				requests: 2,
				replayed: { probe: "after" },
				sent: 1,
				stale: [0, 0],
				callAndResult: ["call", "result"],
			});
		},
		60_000,
	);

	it("keeps a copy of a patched reply only while the run goes, none of a pruned tool result, and applies the prune", async () => {
		const sessionManager = createManager("released");
		const { compactionId, afterReplyId } = seed(sessionManager, { probe: "before" });
		// A large tool result whose details hold what an extension gave them in this process: a function, which no copy
		// takes.
		const SEED_CALL: ToolCall = { type: "toolCall", id: "call-seed", name: RUN_CALL.name, arguments: {} };
		sessionManager.appendMessage({
			...reply("MARK_SEED_CALL"),
			content: [{ type: "text", text: "MARK_SEED_CALL" }, SEED_CALL],
		});
		const resultId = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: SEED_CALL.id,
			toolName: SEED_CALL.name,
			content: [{ type: "text", text: `MARK_LARGE_RESULT ${"x".repeat(64 * 1024)}` }],
			isError: false,
			details: { render: () => "from an extension" },
			timestamp: Date.now(),
		});
		const tool: AgentTool = {
			name: RUN_CALL.name,
			label: "Patch",
			description: "Has a writer that takes no lease patch the session",
			parameters: type({}),
			execute: async () => {
				await patchElsewhere(sessionManager, [
					{ entryId: afterReplyId, message: { content: [{ type: "text", text: "PATCHED AFTER REPLY" }] } },
					{ entryId: compactionId, entry: { warning: "FOREIGN WARNING" } },
				]);
				await recordElsewhere(
					sessionManager,
					"tool_result_prune",
					{ results: [{ entryId: resultId, notice: "SAFE_PRUNE_NOTICE", prunedAt: Date.now() }] },
					false,
				);
				return { content: [{ type: "text", text: "patched" }] };
			},
		};
		const { session, mock } = startSession(sessionManager, { tools: [tool] });
		let heldInRun: number | undefined;
		mock.push({ content: ["MARK_RUN_REPLY", RUN_CALL] });
		mock.push(() => {
			heldInRun = session.foreignPatchedBeforeCount;
			return { content: ["MARK_DONE"] };
		});

		await session.prompt("MARK_RUN_PROMPT");
		await session.waitForIdle();

		const sent = JSON.stringify(mock.calls[1]?.context.messages ?? []);
		const stored = sessionManager.getEntry(resultId);
		const reloaded = await reloadedContext(sessionManager);
		expect({
			requests: mock.calls.length,
			// The patched reply alone: the pruned tool result reaches the loop as the stored object.
			heldInRun,
			heldAfter: session.foreignPatchedBeforeCount,
			patchedSent: sent.includes("PATCHED AFTER REPLY"),
			largeSent: sent.includes("MARK_LARGE_RESULT"),
			pruned:
				stored?.type === "message" && stored.message.role === "toolResult" && stored.message.prunedAt !== undefined,
			live: shapeOf(session.messages),
		}).toEqual({
			requests: 2,
			heldInRun: 1,
			heldAfter: 0,
			patchedSent: true,
			largeSent: false,
			pruned: true,
			live: shapeOf(reloaded),
		});
	});

	it("releases a patched reply's old copy immediately when adopted idle with no reload replay pending", async () => {
		const manager = createManager("released-idle");
		const { afterReplyId } = seed(manager, {});
		const { session, mock } = startSession(manager);
		await patchElsewhere(manager, [
			{ entryId: afterReplyId, message: { content: [{ type: "text", text: "PATCHED WHILE IDLE" }] } },
		]);

		expect(await manager.takeInForeignWrites()).toBe(true);

		expect(shapeOf(session.messages).join("\n")).toContain("PATCHED WHILE IDLE");
		expect(session.foreignPatchedBeforeCount).toBe(0);
		expect(mock.calls).toHaveLength(0);
	});

	it("shows a compaction's warning a cancelled summarizing tree navigation took in on the live summary", async () => {
		const sessionManager = createManager("cancelled-navigation");
		const { compactionId } = seed(sessionManager, { probe: "before" });
		const cwd = path.join(tempDir, "cancelled-navigation");
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_tree", async () => ({ cancel: true }));
			},
			cwd,
			new EventBus(),
			runtime,
			"cancel-tree",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
		const { session } = startSession(sessionManager, { extensionRunner });
		const kept = sessionManager
			.getEntries()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					entry.message.content === "MARK_KEPT_PROMPT",
			);
		if (!kept) throw new Error("Expected the kept prompt");
		await patchElsewhere(sessionManager, [{ entryId: compactionId, entry: { warning: "FOREIGN WARNING" } }]);
		// The render of the agent's messages a take-in that patched a compaction asks for, outside any request.
		const render = SessionMaintenance.prototype.renderArchiveForModel;
		const rendered = Promise.withResolvers<void>();
		vi.spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			await render.apply(this, args);
			if (args[0] === undefined) rendered.resolve();
		});

		const outcome = await session.navigateTree(kept.id, { summarize: true });
		await rendered.promise;

		const summary = session.messages.find(message => message.role === "compactionSummary");
		const compaction = sessionManager.getEntry(compactionId);
		expect({
			cancelled: outcome?.cancelled,
			takenIn: compaction?.type === "compaction" ? compaction.warning : undefined,
			warning: summary?.role === "compactionSummary" ? summary.warning : undefined,
		}).toEqual({ cancelled: true, takenIn: "FOREIGN WARNING", warning: "FOREIGN WARNING" });
	});

	it("sends another writer's patch of a prompt behind the copy a Retry made of it, without the failed reply", async () => {
		const sessionManager = createManager("retry-carrier");
		const promptId = sessionManager.appendMessage({
			role: "user",
			content: "MARK_CARRIER_PROMPT",
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			...reply("", Date.now() - 1_000),
			content: [],
			stopReason: "error",
			errorMessage: "earlier failure",
		});
		// This hidden plan note closes the first failed reply's group without adding a model message between the errors.
		sessionManager.appendCustomMessage({ ...LIVE_ONLY, customType: PREWALK_PLAN_MESSAGE_TYPE });
		sessionManager.appendMessage({
			...reply(""),
			content: [],
			stopReason: "error",
			errorMessage: "overloaded",
		});
		const { session, mock } = startSession(sessionManager);
		mock.push({ content: ["MARK_RETRIED"] });
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		const carrier = session.messages.find(message => getLeftOutTurns(message)?.length);
		expect(
			getLeftOutTurns(carrier)?.map(turn => (turn.role === "assistant" ? turn.errorMessage : turn.role)),
		).toEqual(["earlier failure"]);
		await patchElsewhere(sessionManager, [{ entryId: promptId, message: { content: "PATCHED CARRIER PROMPT" } }]);

		await session.prompt("MARK_NEXT_PROMPT");

		const sent = JSON.stringify(mock.calls.at(-1)?.context.messages ?? []);
		expect({
			requests: mock.calls.length,
			patched: sent.includes("PATCHED CARRIER PROMPT"),
			stale: sent.includes("MARK_CARRIER_PROMPT"),
		}).toEqual({ requests: 2, patched: true, stale: false });
	});

	it("sends another writer's patch of a prompt behind the copy that marks a cut-off reply the context leaves out", async () => {
		const sessionManager = createManager("reply-left-out");
		const { session, mock } = startSession(sessionManager, { replyAs: claude });
		mock.push({ content: [], stopReason: "length" });
		await session.prompt("MARK_MARKED_PROMPT");
		await session.waitForIdle();
		await sessionManager.flush();
		const prompt = sessionManager
			.getEntries()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					JSON.stringify(entry.message.content).includes("MARK_MARKED_PROMPT"),
			);
		if (prompt?.type !== "message" || prompt.message.role !== "user") throw new Error("Expected the stored prompt");
		const patchedContent =
			typeof prompt.message.content === "string"
				? "PATCHED MARKED PROMPT"
				: [{ type: "text" as const, text: "PATCHED MARKED PROMPT" }];
		await patchElsewhere(sessionManager, [{ entryId: prompt.id, message: { content: patchedContent } }]);

		await session.prompt("MARK_NEXT_PROMPT");

		const sent = JSON.stringify(mock.calls.at(-1)?.context.messages ?? []);
		expect({
			requests: mock.calls.length,
			patched: sent.includes("PATCHED MARKED PROMPT"),
			stale: sent.includes("MARK_MARKED_PROMPT"),
		}).toEqual({ requests: 2, patched: true, stale: false });
	});
});
