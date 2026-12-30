/**
 * Regression: the per-turn supersede/useless prune pass rewrote the live context without persisting it, so
 * fork/resume rebuilt a divergent prefix and cold-missed the prompt cache. A from-disk rebuild must match live state.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RESCUE_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core/compaction";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AdvisorOutputQuarantinedError, AdvisorRuntime } from "@oh-my-pi/pi-coding-agent/advisor/runtime";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import type { SessionBridgeClient } from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { SessionPublisher } from "@oh-my-pi/pi-coding-agent/thread/session-publisher";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";
import { userMsg as user } from "./utilities";

const BIG_CALL_ID = "call-big-useless";
const BIG_TEXT = "match line\n".repeat(20000);
const ADVISOR_REPLY = "ADVISOR_REPLY_SENTINEL";
const FIRST_PROMPT = "Investigate every module of the project.";
const model = sonnet();
const assistantMessage = (content: AssistantMessage["content"]): AssistantMessage => ({
	...createAssistantMessage(""),
	content,
	model: model.id,
	stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
});
const say = (text: string) => assistantMessage([{ type: "text", text }]);

function toolResult(toolCallId: string, toolName: string, text: string, useless = false): ToolResultMessage {
	const content = [{ type: "text" as const, text }];
	return { role: "toolResult", toolCallId, toolName, content, isError: false, useless, timestamp: Date.now() };
}

const grepCall = (id: string, pattern: string) =>
	assistantMessage([{ type: "toolCall", id, name: "grep", arguments: { pattern } }]);

/** A prune-elided copy of a tool result, as the rebuild produces it. */
const pruned = (message: AgentMessage) =>
	({ ...message, content: [{ type: "text", text: USELESS_NOTICE }], prunedAt: Date.now() }) as AgentMessage;

function resultText(messages: readonly AgentMessage[], toolCallId = BIG_CALL_ID): string | undefined {
	const message = messages.find(candidate => candidate.role === "toolResult" && candidate.toolCallId === toolCallId);
	const block = message?.role === "toolResult" ? message.content.find(part => part.type === "text") : undefined;
	return block?.type === "text" ? block.text : undefined;
}

/**
 * File storage that counts the bytes the session layer hands it — whole-body
 * publishes plus appended lines — and can fail one append, the way a full or
 * read-only disk refuses a write.
 */
class InstrumentedFileSessionStorage extends FileSessionStorage {
	bytesWritten = 0;
	/** The next appended line containing this text throws instead of landing. */
	failNextAppendContaining: string | undefined;

	override writeTextSync(filePath: string, content: string, options?: SessionStorageWriteOptions): void {
		this.bytesWritten += Buffer.byteLength(content, "utf8");
		super.writeTextSync(filePath, content, options);
	}

	override writeTextAtomic(filePath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.bytesWritten += Buffer.byteLength(content, "utf8");
		return super.writeTextAtomic(filePath, content, options);
	}

	override openWriter(
		filePath: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(filePath, options);
		const admit = (line: string): void => {
			const marker = this.failNextAppendContaining;
			if (marker !== undefined && line.includes(marker)) {
				this.failNextAppendContaining = undefined;
				throw new Error("injected append failure");
			}
			this.bytesWritten += Buffer.byteLength(line, "utf8");
		};
		return {
			append: line => {
				admit(line);
				return writer.append(line);
			},
			appendSync: line => {
				admit(line);
				if (!writer.appendSync) throw new Error("file writer lost appendSync");
				writer.appendSync(line);
			},
			flush: () => writer.flush(),
			flushSync: () => writer.flushSync?.(),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
	}
}

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
}, 50_000);

<<<<<<< HEAD
/**
 * Session whose only prune candidate is a big useless result inside the cache-warm window.
 * `seed` appends more history behind it before the session starts.
 */
function setup(options: { seed?: (sessionManager: SessionManager) => void } = {}) {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
||||||| 571236a1085b
/** Session whose only prune candidate is a big useless result inside the cache-warm window. */
function setup() {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
=======
/** Session whose only prune candidate is a big useless result inside the cache-warm window. */
function setup(kept: "in a file" | "in memory" = "in a file") {
	const storage = new InstrumentedFileSessionStorage();
	const sessionManager =
		kept === "in memory"
			? SessionManager.inMemory()
			: SessionManager.create(harnessDir().path(), harnessDir().path(), storage);
	onDispose(() => sessionManager.close());
>>>>>>> 0937feb22ad2
	[
		user(FIRST_PROMPT),
		grepCall(BIG_CALL_ID, "TODO"),
		toolResult(BIG_CALL_ID, "grep", BIG_TEXT, true),
		say("Nothing relevant found; moving on."),
	].forEach(message => sessionManager.appendMessage(message));
	options.seed?.(sessionManager);
	const advisorModel = createMockModel({ provider: "anthropic", handler: { content: [ADVISOR_REPLY] } });
	const { session } = createTestSession({
		sessionManager,
		messages: [],
		mock: { provider: "anthropic", handler: { content: ["Primary step done."] } },
		settings: { "compaction.dropUseless": true, "compaction.supersedeReads": true },
		config: {
			advisorStreamFn: advisorModel.stream,
			// Enough for `#withEvalStateContext` to append its synthetic message once history holds an `eval` call.
			evalToolSession: { cwd: harnessDir().path(), getEvalSessionId: () => "prune-eval" } as unknown as ToolSession,
		},
	});
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	return { session, sessionManager, storage, advisorModel };
}

/** Commits a turn outside the agent loop (no advisor review); its agent end runs the prune pass. */
async function commitTurn(session: AgentSession, messages: AgentMessage[] = [say("Continuing.")]) {
	for (const message of messages) session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages });
	await session.waitForIdle();
}

/** Counts advisor context resets caused by a changed delivered prefix during `run`. */
async function prefixResets(run: () => Promise<void>): Promise<number> {
	const debug = vi.spyOn(logger, "debug");
	await run();
	return debug.mock.calls.filter(
		([message, details]) =>
			message === "advisor context reset" && JSON.stringify(details).includes("delivered-prefix-changed"),
	).length;
}

/** An AdvisorRuntime over a stub agent whose transcript is `snapshotMessages()`. */
function runtimeOver(snapshotMessages: () => AgentMessage[], prompt = async (_input: unknown) => {}) {
	const agent = { prompt, abort: () => {}, reset: () => {}, state: { messages: [] } };
	return new AdvisorRuntime(agent, { snapshotMessages }, 0);
}

describe("AgentSession per-turn prune persistence", () => {
<<<<<<< HEAD
	it("persists the prune as a branch-local delta without overwriting the transcript or sibling branches", async () => {
||||||| 571236a1085b
	it("persists the pruned rewrite so a from-disk rebuild matches the live context", async () => {
=======
	async function rebuiltResultText(
		sessionManager: SessionManager,
		toolCallId = BIG_CALL_ID,
	): Promise<string | undefined> {
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const reloaded = await SessionManager.open(sessionFile, harnessDir().path());
		return resultText(reloaded.buildSessionContext().messages, toolCallId);
	}

	async function wholeFileReaderTexts(
		sessionManager: SessionManager,
		toolCallId = BIG_CALL_ID,
	): Promise<Record<string, string | undefined>> {
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const root = harnessDir().path();
		const forked = await SessionManager.forkFrom(sessionFile, root, path.join(root, "fork"), undefined, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
		});
		const parentFile = path.join(root, "export", "parent.jsonl");
		fs.mkdirSync(path.join(root, "export", "parent"), { recursive: true });
		fs.copyFileSync(sessionFile, path.join(root, "export", "parent", "Helper.jsonl"));
		const subSession = (await collectSubSessions(parentFile)).Helper;
		if (!subSession) throw new Error("Expected the copied session as an exported subagent transcript");
		const exported = subSession.entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		return {
			resume: await rebuiltResultText(sessionManager, toolCallId),
			fork: resultText(forked.buildSessionContext().messages, toolCallId),
			readOnly: resultText(await loadSessionMessagesReadOnly(sessionFile), toolCallId),
			htmlSubSession: resultText(exported, toolCallId),
		};
	}

	it("persists the prune so every whole-file reader rebuilds the live context", async () => {
>>>>>>> 0937feb22ad2
		const { session, sessionManager } = setup();
		const prePruneLeafId = sessionManager.getLeafId()!;
		const rewrite = vi.spyOn(sessionManager, "rewriteEntries");
		await commitTurn(session);
		expect(rewrite).not.toHaveBeenCalled();
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
		expect(resultText(sessionManager.buildSessionContext({ transcript: true }).messages)).toBe(BIG_TEXT);

		await sessionManager.flush();
<<<<<<< HEAD
		const reloaded = await SessionManager.open(sessionManager.getSessionFile()!, harnessDir().path());
		expect(resultText(reloaded.buildSessionContext().messages)).toBe(USELESS_NOTICE);
		expect(resultText(reloaded.buildSessionContext({ transcript: true }).messages)).toBe(BIG_TEXT);

		// Rewinding to before the prune delta restores the original tool result on the new branch.
		reloaded.branch(prePruneLeafId);
		expect(resultText(reloaded.buildSessionContext().messages)).toBe(BIG_TEXT);
||||||| 571236a1085b
		const reloaded = await SessionManager.open(sessionManager.getSessionFile()!, harnessDir().path());
		expect(resultText(reloaded.buildSessionContext().messages)).toBe(USELESS_NOTICE);
=======
		expect(await wholeFileReaderTexts(sessionManager)).toEqual({
			resume: USELESS_NOTICE,
			fork: USELESS_NOTICE,
			readOnly: USELESS_NOTICE,
			htmlSubSession: USELESS_NOTICE,
		});
>>>>>>> 0937feb22ad2
	});

<<<<<<< HEAD
	it("prunes a result behind an OpenAI remote compaction that the active model reads instead of replaying", async () => {
		const { session } = setup({
			seed: sessionManager => {
				const keptId = sessionManager.appendMessage(user("After the grep."));
				const compactionItem = { type: "compaction", encrypted_content: "opaque-native-state" };
				sessionManager.appendCompaction("Remote compaction placeholder", "Remote compaction", keptId, 10_000, {
					method: "remote",
					preserveData: {
						openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
					},
				});
			},
		});
		// Claude reads the raw history behind the compaction it cannot replay.
		expect(resultText(session.agent.state.messages)).toBe(BIG_TEXT);

		await commitTurn(session);

		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
	});

	it("settles the run and keeps the result intact when persisting the prune delta fails", async () => {
		const { session, sessionManager } = setup();
		const append = vi.spyOn(sessionManager, "appendShakeDelta").mockRejectedValueOnce(new Error("append failed"));
||||||| 571236a1085b
	it("settles the run and restores the result when persisting the prune fails", async () => {
		const { session, sessionManager } = setup();
		const rewrite = vi.spyOn(sessionManager, "rewriteEntries").mockRejectedValueOnce(new Error("rewrite failed"));
=======
	it("replaces already-published worker transcript entries when a turn prunes them in place", async () => {
		const { session } = setup();
		const notify = vi.fn();
		const publisher = new SessionPublisher(session, { remote: { notify } } as unknown as SessionBridgeClient);
		try {
			publisher.watch(true);
			expect(notify).toHaveBeenCalledWith(
				"view",
				session.instanceKey,
				expect.anything(),
				expect.objectContaining({ entries: expect.any(Array) }),
				expect.anything(),
			);
			expect(resultText(session.buildTranscriptSessionContext().messages)).toBe(BIG_TEXT);
			notify.mockClear();

			await commitTurn(session);
			publisher.flush();

			expect(notify).toHaveBeenCalledWith(
				"entries",
				session.instanceKey,
				expect.objectContaining({
					kind: "replace",
					entries: expect.arrayContaining([
						expect.objectContaining({
							type: "message",
							message: expect.objectContaining({
								role: "toolResult",
								toolCallId: BIG_CALL_ID,
								content: [{ type: "text", text: USELESS_NOTICE }],
							}),
						}),
					]),
				}),
			);
		} finally {
			publisher.close();
		}
	});

	it("persists a prune in bytes that do not grow with the transcript", async () => {
		const { session, sessionManager, storage } = setup();
		const lateCallId = "call-late-useless";
		for (let i = 0; i < 4; i++) {
			sessionManager.appendMessage(user(`history line ${i}\n`.repeat(50_000)));
			sessionManager.appendMessage(say(`Noted part ${i}.`));
		}
		sessionManager.appendMessage(grepCall(lateCallId, "FIXME"));
		sessionManager.appendMessage(toolResult(lateCallId, "grep", "late match\n".repeat(20000), true));
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		expect(fs.statSync(sessionFile).size).toBeGreaterThan(2 * 1024 * 1024);

		storage.bytesWritten = 0;
		await commitTurn(session);
		await sessionManager.flush();

		expect(resultText(session.agent.state.messages, lateCallId)).toBe(USELESS_NOTICE);
		expect(storage.bytesWritten).toBeLessThan(fs.statSync(sessionFile).size);
		expect(await rebuiltResultText(sessionManager, lateCallId)).toBe(USELESS_NOTICE);
	});

	it("settles the run and lands the prune durably after its write fails", async () => {
		const { session, sessionManager, storage } = setup();
		storage.failNextAppendContaining = "tool_result_prune";
		const persistenceErrors: string[] = [];
		const unsubscribePersistence = sessionManager.onPersistenceError(error => persistenceErrors.push(error.message));
>>>>>>> 0937feb22ad2
		const settles: string[] = [];
		session.subscribeRunState(state => settles.push(state));
		session.subscribe(event => {
			if (event.type === "agent_end" || event.type === "agent_pause") settles.push(event.type);
		});
		try {
			await commitTurn(session);

<<<<<<< HEAD
		// The run reports idle and publishes one agent_end, so the UI stops its working indicator.
		expect(append).toHaveBeenCalledTimes(1);
		expect(settles).toEqual(["running", "idle", "agent_end"]);
		expect(notices.some(message => message.includes("append failed"))).toBe(true);
		// The original result was never mutated: live context matches durable history.
		expect(resultText(session.agent.state.messages)).toBe(BIG_TEXT);
		const entry = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult");
		expect(entry).toMatchObject({ message: { content: [{ type: "text", text: BIG_TEXT }] } });
		expect(
			entry?.type === "message" && entry.message.role === "toolResult" ? entry.message.prunedAt : null,
		).toBeUndefined();
||||||| 571236a1085b
		// The run reports idle and publishes one agent_end, so the UI stops its working indicator.
		expect(rewrite).toHaveBeenCalledTimes(1);
		expect(settles).toEqual(["running", "idle", "agent_end"]);
		expect(notices.some(message => message.includes("rewrite failed"))).toBe(true);
		// The blanked result was restored: live context matches durable history.
		expect(resultText(session.agent.state.messages)).toBe(BIG_TEXT);
		const entry = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult");
		expect(entry).toMatchObject({ message: { content: [{ type: "text", text: BIG_TEXT }], prunedAt: undefined } });
=======
			// The run reports idle and publishes one agent_end, so the UI stops its working indicator.
			expect(settles).toEqual(["running", "idle", "agent_end"]);
			expect(persistenceErrors).toEqual(["injected append failure"]);
			expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);

			// The next entry recovers the store, and the file then rebuilds to the live (pruned) context.
			sessionManager.appendCustomEntry("prune-persistence-probe");
			await sessionManager.flush();
			expect(await rebuiltResultText(sessionManager)).toBe(USELESS_NOTICE);
		} finally {
			unsubscribePersistence();
		}
>>>>>>> 0937feb22ad2
	});

	/** Advisor enabled; `reviewedTurn` runs a real primary turn (advisor delta + prune pass). */
	function advisorSetup() {
		const harness = setup();
		harness.session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(harness.session.setAdvisorEnabled(true)).toBe(true);
		const reviewedTurn = async (text: string) => {
			await harness.session.agent.prompt(text);
			await harness.session.waitForIdle();
			expect(await harness.session.waitForAdvisorCatchup(2_000)).toBe(true);
		};
		/** The advisor kept its own history and was not re-sent (or re-primed with) the transcript. */
		const expectIncrementalReview = async (text: string) => {
			expect(await prefixResets(() => reviewedTurn(text))).toBe(0);
			const request = JSON.stringify(harness.advisorModel.calls.at(-1)?.context.messages);
			expect(request).toContain(ADVISOR_REPLY);
			expect(request).not.toContain(FIRST_PROMPT);
		};
		return { ...harness, reviewedTurn, expectIncrementalReview };
	}

	// Context rebuilds hand the advisor equal clones; the comparison falls through to the pruned content's fingerprint.
	it.each([false, true])("reviews the step after a prune incrementally (equal clone: %p)", async clone => {
		const { session, reviewedTurn, expectIncrementalReview } = advisorSetup();
		await reviewedTurn("turn one");
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
		if (clone) session.agent.replaceMessages(structuredClone(session.agent.state.messages));
		await expectIncrementalReview("turn two");
	});

	it("keeps the advisor's context across two prunes while the eval state message keeps its slot", async () => {
		const { session, reviewedTurn, expectIncrementalReview } = advisorSetup();
		// An `eval` call makes the next display rebuild append an `eval-state-context` snapshot at the tail.
		await commitTurn(session, [
			assistantMessage([{ type: "toolCall", id: "call-eval", name: "eval", arguments: { code: "1 + 1" } }]),
			toolResult("call-eval", "eval", "2"),
			say("Evaluated."),
		]);
		const evalSlots = () =>
			session.agent.state.messages.flatMap((message, index) =>
				message.role === "custom" && message.customType === "eval-state-context" ? [index] : [],
			);
		const slot = session.agent.state.messages.length - 1;
		expect(evalSlots()).toEqual([slot]);
		await reviewedTurn("turn one");

		// Second prune: the persisted snapshot stays where it was sent; no copy moves to the tail.
		await commitTurn(session, [
			grepCall("call-big-2", "FIXME"),
			toolResult("call-big-2", "grep", "other line\n".repeat(20000), true),
			say("Nothing there either."),
		]);
		expect(evalSlots()).toEqual([slot]);
		await expectIncrementalReview("turn two");
	});

	it("still resets when a delivered message the prune did not elide was replaced", async () => {
		const messages: AgentMessage[] = [user("one"), toolResult("call-a", "read", "file body"), user("two")];
		const runtime = runtimeOver(() => messages);
		runtime.onTurnEnd(messages);
		await runtime.waitForCatchup(1_000, 1);
		// The prune elides the result while an unrelated rewrite replaced another delivered message.
		messages[1] = pruned(messages[1]);
		messages[2] = user("two, edited");
		runtime.rebaseDeliveredPrefix("prune-tool-outputs");
		messages.push(user("next step"));

		const resets = await prefixResets(async () => {
			runtime.onTurnEnd(messages);
			await runtime.waitForCatchup(1_000, 1);
		});
		expect(resets).toBe(1);
		runtime.dispose();
	});

	it("re-primes a quarantined review from the pruned transcript, not the pre-prune snapshot", async () => {
		const firstPrompt = Promise.withResolvers<void>();
		const firstPromptStarted = Promise.withResolvers<void>();
		const replay = Promise.withResolvers<string>();
		const result = toolResult("call-big", "grep", "match line\n".repeat(30).trimEnd());
		let current: AgentMessage[] = [user("one"), grepCall("call-big", "TODO"), result];
		let promptCalls = 0;
		// The live session swaps in a new array on every rebuild; mirror that.
		const snapshot = () => current;
		const runtime = runtimeOver(snapshot, async input => {
			if (++promptCalls > 1) return replay.resolve(JSON.stringify(input));
			firstPromptStarted.resolve();
			await firstPrompt.promise;
		});
		runtime.onTurnEnd(current);
		await firstPromptStarted.promise;
		// Queued while the first review still runs, so the quarantine re-primes.
		current = [...current, user("two")];
		runtime.onTurnEnd(current);
		// The prune rebuilds the transcript into a fresh array with the result elided.
		current = current.map(message => (message.role === "toolResult" ? pruned(message) : message));
		runtime.rebaseDeliveredPrefix("prune-tool-outputs");

		firstPrompt.reject(new AdvisorOutputQuarantinedError("quarantined"));
		const replayed = await replay.promise;
		expect(replayed).toContain("⇒ ok · 1 line");
		expect(replayed).not.toContain("30 lines");
		runtime.dispose();
	});
	describe("passes across compaction and reset boundaries", () => {
		const fileBody = "export const value = 1;\n".repeat(200);
		const readCall = (id: string) =>
			assistantMessage([{ type: "toolCall", id, name: "read", arguments: { path: "src/a.ts" } }]);
		const readResult = (id: string) => toolResult(id, "read", fileBody);

		function compactAwayReadCall(
			session: AgentSession,
			manager: SessionManager,
		): { callEntryId: string; keptId: string } {
			const callEntryId = manager.appendMessage(readCall("call-kept"));
			const keptId = manager.appendMessage(readResult("call-kept"));
			manager.appendCompaction("Read src/a.ts.", undefined, keptId, 10_000);
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			return { callEntryId, keptId };
		}
		async function lookedUpCall(session: AgentSession, manager: SessionManager): Promise<WeakRef<object>> {
			const { callEntryId } = compactAwayReadCall(session, manager);
			await commitTurn(session, [say("Read it.")]);
			const entry = manager.getEntry(callEntryId);
			if (!entry) throw new Error("Expected summarized call");
			return new WeakRef(entry);
		}

		it.each(["new", "resume", "branch", "dispose"] as const)(
			"releases a summarized call cached by a stale pass on %s",
			async ending => {
				const { session, sessionManager } = setup();
				const call = await lookedUpCall(session, sessionManager);
				let ended: boolean;
				if (ending === "new") ended = await session.newSession();
				else if (ending === "dispose") {
					await session.dispose();
					ended = true;
				} else if (ending === "branch") {
					const prompt = sessionManager
						.getBranch()
						.find(entry => entry.type === "message" && entry.message.role === "user");
					if (!prompt) throw new Error("Expected seeded prompt");
					ended = !(await session.branch(prompt.id)).cancelled;
				} else {
					const manager = SessionManager.create(harnessDir().path(), harnessDir().join("other-sessions"));
					onDispose(() => manager.close());
					manager.appendMessage(user("Another conversation."));
					await manager.ensureOnDisk();
					const file = manager.getSessionFile();
					if (!file) throw new Error("Expected saved session");
					await manager.close();
					ended = await session.switchSession(file);
				}
				expect(ended).toBe(true);
				expect(await collected(call, COLLECT_DEADLINE_MS)).toBe(true);
			},
			45_000,
		);

		it("releases the cached prefix even when new-session journal creation fails", async () => {
			const { session, sessionManager } = setup();
			const call = await lookedUpCall(session, sessionManager);
			const failure = new Error("injected journal write failure");
			const ensureOnDisk = vi.spyOn(sessionManager, "ensureOnDisk").mockRejectedValue(failure);
			let outcome: unknown;
			try {
				outcome = await session.newSession().then(
					() => "started",
					(error: unknown) => error,
				);
			} finally {
				ensureOnDisk.mockRestore();
			}
			expect(outcome).toBe(failure);
			expect(sessionManager.getBranch()).toEqual([]);
			expect(await collected(call, COLLECT_DEADLINE_MS)).toBe(true);
		}, 45_000);

		it("does not prune a pre-clear retained read when the same file is read after clear", async () => {
			const { session, sessionManager } = setup();
			const { keptId } = compactAwayReadCall(session, sessionManager);
			await commitTurn(session, [say("Read it.")]);
			expect(await session.resetSessionContext()).toBeDefined();
			await commitTurn(session, [readCall("call-newer"), readResult("call-newer"), say("Read it again.")]);
			const entry = sessionManager.getEntry(keptId);
			const message = entry?.type === "message" ? entry.message : undefined;
			expect(message).toMatchObject({ content: [{ type: "text", text: fileBody }] });
			expect(message && "prunedAt" in message ? message.prunedAt : undefined).toBeUndefined();
		}, 20_000);

		function compactAcrossClear(session: AgentSession, manager: SessionManager, snapshotId: string): string {
			manager.appendResetBoundary();
			manager.appendMessage(readCall("call-live"));
			const liveId = manager.appendMessage(readResult("call-live"));
			manager.appendCompaction("Investigated the project.", undefined, "", 10_000, {
				providerReplayThroughEntryId: snapshotId,
				preserveData: {
					anthropicCompaction: { provider: "anthropic", content: "Investigated the project.", signature: "sig" },
				},
			});
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			expect(
				session.agent.state.messages.some(
					message => message.role === "toolResult" && message.toolCallId === "call-live",
				),
			).toBe(true);
			return liveId;
		}
		function storedResult(manager: SessionManager, id: string): ToolResultMessage {
			const entry = manager.getEntry(id);
			if (entry?.type !== "message" || entry.message.role !== "toolResult")
				throw new Error("Expected stored result");
			return entry.message;
		}
		it.each(["prune", "shake"] as const)(
			"keeps a post-clear read in %s scope when native compaction crossed clear",
			async pass => {
				const { session, sessionManager } = setup();
				const snapshotId = sessionManager.getLeafId();
				if (!snapshotId) throw new Error("Expected seeded history");
				const liveId = compactAcrossClear(session, sessionManager, snapshotId);
				if (pass === "prune") {
					await commitTurn(session, [readCall("call-newer"), readResult("call-newer"), say("Read it again.")]);
					expect(storedResult(sessionManager, liveId).prunedAt).toBeDefined();
				} else {
					const result = await session.shake("elide", { config: RESCUE_SHAKE_CONFIG });
					expect(result.toolResultsDropped).toBe(1);
					expect(storedResult(sessionManager, liveId).content).not.toEqual([{ type: "text", text: fileBody }]);
				}
			},
			10_000,
		);
		it("prunes a useless pre-clear result still sent after a native compaction crossed clear", async () => {
			const { session, sessionManager } = setup();
			const branch = sessionManager.getBranch();
			const prompt = branch.find(entry => entry.type === "message" && entry.message.role === "user");
			const grep = branch.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolCallId === BIG_CALL_ID,
			);
			if (!prompt || !grep) throw new Error("Expected seeded prompt and result");
			compactAcrossClear(session, sessionManager, prompt.id);
			expect(
				session.agent.state.messages.some(
					message => message.role === "toolResult" && message.toolCallId === BIG_CALL_ID,
				),
			).toBe(true);
			await commitTurn(session, [say("Moving on.")]);
			expect(storedResult(sessionManager, grep.id).prunedAt).toBeDefined();
			expect(storedResult(sessionManager, grep.id).content).toEqual([{ type: "text", text: USELESS_NOTICE }]);
		}, 10_000);

		/** What an OpenAI remote compaction stores: only OpenAI's models can read it. */
		const openAiOnly = () => {
			const compactionItem = { type: "compaction", encrypted_content: "native-state" };
			return {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
			};
		};
		const rebuildContext = (session: AgentSession) =>
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const seededResultId = (manager: SessionManager): string => {
			const entry = manager
				.getBranch()
				.find(candidate => candidate.type === "message" && candidate.message.role === "toolResult");
			if (!entry) throw new Error("Expected seeded result");
			return entry.id;
		};

		// If this regresses, each request sends a useless result again in full, or the pass blanks one that no request
		// sends and the transcript loses it.
		it.each([
			{ after: "no clear", cleared: false },
			{ after: "a clear", cleared: true },
		])(
			"starts at the newest compaction the model can read when a newer one is OpenAI's, with $after between them",
			async ({ cleared }) => {
				const { session, sessionManager } = setup("in memory");
				const summarizedId = seededResultId(sessionManager);
				const keptId = sessionManager.appendMessage(user("Look for the others."));
				sessionManager.appendCompaction("Nothing found yet.", undefined, keptId, 10_000);
				sessionManager.appendMessage(grepCall("call-between", "FIXME"));
				const betweenId = sessionManager.appendMessage(toolResult("call-between", "grep", BIG_TEXT, true));
				sessionManager.appendMessage(say("Nothing there either."));
				if (cleared) sessionManager.appendResetBoundary();
				const newestId = sessionManager.appendMessage(user("Go on."));
				sessionManager.appendCompaction("OpenAI's own state.", undefined, newestId, 10_000, {
					preserveData: openAiOnly(),
				});
				rebuildContext(session);
				expect(resultText(session.agent.state.messages)).toBeUndefined();
				expect(resultText(session.agent.state.messages, "call-between")).toBe(cleared ? undefined : BIG_TEXT);

				await commitTurn(session);

				const whole: ToolResultMessage["content"] = [{ type: "text", text: BIG_TEXT }];
				expect({
					summarized: storedResult(sessionManager, summarizedId).content,
					between: storedResult(sessionManager, betweenId).content,
				}).toEqual({ summarized: whole, between: cleared ? whole : [{ type: "text", text: USELESS_NOTICE }] });
			},
			10_000,
		);

		/** Each takes the seeded result out of the model's context, and gives the change that brings it back. */
		const RETURNS: Record<string, (manager: SessionManager) => () => unknown> = {
			"a move to the branch without the clear": manager => {
				const leafId = manager.getLeafId();
				if (!leafId) throw new Error("Expected seeded history");
				manager.appendResetBoundary();
				return () => manager.branch(leafId);
			},
			"a restore of the state before the clear": manager => {
				const before = manager.captureState();
				manager.appendResetBoundary();
				return () => manager.restoreState(before);
			},
			"a patch that makes the only compaction OpenAI's": manager => {
				const keptId = manager.appendMessage(user("Go on."));
				const compactionId = manager.appendCompaction("Nothing found.", undefined, keptId, 10_000);
				return () => manager.patchEntries([{ entryId: compactionId, entry: { preserveData: openAiOnly() } }]);
			},
		};
		// If this regresses, a pass keeps the range that an earlier turn's pass found, and every later request sends the
		// result again in full.
		it.each(Object.keys(RETURNS))(
			"prunes a useless result that %s brings back into the context",
			async change => {
				const { session, sessionManager } = setup("in memory");
				const resultId = seededResultId(sessionManager);
				const bringBack = RETURNS[change]!(sessionManager);
				rebuildContext(session);
				await commitTurn(session, [say("Noted.")]);
				expect(storedResult(sessionManager, resultId).content).toEqual([{ type: "text", text: BIG_TEXT }]);

				await bringBack();
				rebuildContext(session);
				expect(resultText(session.agent.state.messages)).toBe(BIG_TEXT);
				await commitTurn(session, [say("Moving on.")]);
				expect(storedResult(sessionManager, resultId).content).toEqual([{ type: "text", text: USELESS_NOTICE }]);
			},
			10_000,
		);
	});
});
