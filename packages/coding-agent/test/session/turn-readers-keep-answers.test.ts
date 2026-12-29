/**
 * The readers that each turn asks of a session's whole branch or file walk it once, at their first read, and keep the
 * answer: from then on each reads on from the entry where it stopped. After every write of a made-up session
 * (`made-up-sessions.ts`: appends, copies, patches, compactions, `/clear`, moves to other branches), and after live
 * prunes, patches and edits between them, every reader gives what a first read of the same entries gives, in the
 * session and in a clone, which shares its entries. None reads an old entry again after an append, a prune or a patch;
 * after an edit, the readers of the model's role, the stored messages, the usage and the eval history start at the
 * edited entry. `OMP_TEST_READER_WALK_SEEDS` sets how many sessions; `bun test <this file> -t "seed <n>$"` runs one
 * again.
 */
import { afterAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { blankToolResult } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { branchReferences } from "@oh-my-pi/pi-coding-agent/atoms/branch-references";
import { hasEvalActivity } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { reasoningBoundaries } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import {
	type BranchPromptCacheObservation,
	observePromptCache,
	PromptCacheObservationReader,
} from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { branchModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	isRouterModelChange,
	type ModelChangeEntry,
	type SessionEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	lastModelChangeRole,
	SessionEntryIndex,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { activeModelUsages } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { branchPromptRecords } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { journaledPromptDigests } from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { TurnPersistenceIndex } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { latestTodoPhases } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { madeUpSession, WRITE_KINDS } from "./made-up-sessions";

const SEEDS = Number(process.env.OMP_TEST_READER_WALK_SEEDS ?? 24);
/** A live prune follows every so many writes, */
const PRUNE_EVERY = 5;
/** and a patch and an edit that a clone has to see every so many. */
const EDIT_EVERY = 7;

type ReadSession = Pick<
	SessionManager,
	"getBranchView" | "getEntriesView" | "editRevision" | "changeCount" | "firstChangedSince"
>;

/** What the readers that take a session's views answer. */
function viewAnswers(session: ReadSession) {
	const { promptDigest, toolsDigest, stored, tools } = branchPromptRecords(session);
	return {
		promptDigest,
		toolsDigest,
		stored: new Map(stored),
		tools: new Map(tools),
		journaled: new Set(journaledPromptDigests(session)),
		references: branchReferences(session),
		boundaries: new Map(reasoningBoundaries(session)),
		todo: latestTodoPhases(session),
		mentions: branchModelMentions(session),
		evalActivity: hasEvalActivity(session),
		usages: [...activeModelUsages(session)],
	};
}

/** What the manager's getters answer for its branch. */
interface GetterAnswers {
	role: string | undefined;
	/** The role past temporary switches. */
	assignedRole: string | undefined;
	/** The role past the router's moves. */
	requestedRole: string | undefined;
	lastChange: ModelChangeEntry | undefined;
	pins: Map<string, { hash: string; lastUsedAt: number }>;
}

function getterAnswers(session: SessionManager): GetterAnswers {
	return {
		role: session.getLastModelChangeRole(),
		assignedRole: session.getLastModelChangeRole({ skipEphemeral: true }),
		requestedRole: session.getLastModelChangeRole({ skipRouterMoves: true }),
		lastChange: session.getLastModelChange(),
		pins: session.getCredentialPins(),
	};
}

/** {@link getterAnswers} by a walk over the whole branch. */
function walkedGetterAnswers(branch: readonly SessionEntry[]): GetterAnswers {
	const changes = branch.filter(entry => entry.type === "model_change");
	const pins = new Map<string, { hash: string; lastUsedAt: number }>();
	for (const entry of branch) {
		if (entry.type === "credential_pin") {
			pins.set(entry.provider, { hash: entry.hash, lastUsedAt: new Date(entry.timestamp).getTime() });
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const pin = pins.get(entry.message.provider);
			if (pin) pin.lastUsedAt = Math.max(pin.lastUsedAt, entry.message.timestamp);
		}
	}
	return {
		role: lastModelChangeRole(branch),
		assignedRole: lastModelChangeRole(branch, { skipEphemeral: true }),
		requestedRole: lastModelChangeRole(branch, { skipRouterMoves: true }),
		lastChange: changes.findLast(entry => !isRouterModelChange(entry)),
		pins,
	};
}

/** `observation`, its reply named by time: a cold entry's message is another object than the one it was read from. */
function observed(observation: BranchPromptCacheObservation | undefined) {
	return observation && { ...observation, reply: observation.reply.timestamp };
}

/** Whether the branch holds each of `probes`, by its key and with its content. */
function persisted(index: TurnPersistenceIndex, session: SessionManager, probes: readonly AgentMessage[]) {
	index.sync(session);
	return probes.map(message => ({ key: index.hasKey(message), message: index.hasMessage(message) }));
}

/** Blanks the newest whole tool result as a turn's end does. Returns the message as it was before. */
function pruneNewestResult(session: SessionManager, prunedAt: number): ToolResultMessage | undefined {
	const entry = session
		.getEntriesView()
		.findLast(
			candidate =>
				candidate.type === "message" &&
				candidate.message.role === "toolResult" &&
				candidate.message.prunedAt === undefined,
		);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") return undefined;
	const before = { ...entry.message };
	const notice = `pruned at ${prunedAt}`;
	blankToolResult(entry.message, notice, prunedAt);
	session.notifyPruned([{ entryId: entry.id }]);
	session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
		results: [{ entryId: entry.id, notice, prunedAt }],
	});
	return before;
}

/** The two readers a session keeps for itself. */
class KeptReaders {
	readonly index = new TurnPersistenceIndex();
	readonly cache = new PromptCacheObservationReader();
}

/** `session`'s kept answers must be those of a first read. `more`: messages to look up beside some of its own. */
function expectFirstReadAnswers(
	session: SessionManager,
	{ index, cache }: KeptReaders,
	after: string,
	more: readonly AgentMessage[],
): void {
	const branch = session.getBranchView();
	const messages = session.getEntriesView().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
	const probes = [...messages.filter((_, at) => at % 13 === 0 || at >= messages.length - 3), ...more];
	// Arrays no reader has seen, so each of these reads starts at the first entry.
	const copies = { branch: [...branch], entries: [...session.getEntriesView()] };
	const unread: ReadSession = {
		getBranchView: () => copies.branch,
		getEntriesView: () => copies.entries,
		editRevision: session.editRevision,
		changeCount: session.changeCount,
		firstChangedSince: () => 0,
	};
	const counted = new SessionEntryIndex();
	counted.rebuild(copies.entries);
	expect({
		after,
		...viewAnswers(session),
		...getterAnswers(session),
		usage: session.getUsageStatistics(),
		cache: observed(cache.read(branch, session.editRevision)),
		persisted: persisted(index, session, probes),
	}).toEqual({
		after,
		...viewAnswers(unread),
		...walkedGetterAnswers(branch),
		usage: counted.usageSnapshot(),
		cache: observed(observePromptCache(branch)),
		persisted: persisted(new TurnPersistenceIndex(), session, probes),
	});
}

function evalReply(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "call-eval", name: "eval", arguments: { code: "1 + 1" } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

/** Each reader by itself, as its callers ask it: a new one for a session. */
const READERS: Record<string, () => (session: SessionManager) => unknown> = {
	"model role": () => session => session.getLastModelChangeRole(),
	"last model change": () => session => session.getLastModelChange(),
	"credential pins": () => session => session.getCredentialPins(),
	"stored messages": () => {
		const index = new TurnPersistenceIndex();
		return session => index.sync(session);
	},
	"prompt cache": () => {
		const reader = new PromptCacheObservationReader();
		return session => reader.read(session.getBranchView(), session.editRevision);
	},
	"prompt and tool records": () => branchPromptRecords,
	"journaled prompts": () => journaledPromptDigests,
	"reasoning boundaries": () => reasoningBoundaries,
	"side calls' usage": () => activeModelUsages,
	"eval history": () => hasEvalActivity,
	"to-do list": () => latestTodoPhases,
	"model mentions": () => branchModelMentions,
	"image numbers and secrets": () => branchReferences,
};

describe("a reader walks the branch once, at its first read", () => {
	for (const [name, make] of Object.entries(READERS)) {
		it(`${name}: takes no old entry again after an append, a prune or a patch`, async () => {
			const session = SessionManager.inMemory();
			session.appendMessage({ role: "user", content: "start", timestamp: 1 });
			session.appendCustomEntry("note");
			session.appendMessage({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "grep",
				content: [{ type: "text", text: "a match" }],
				isError: false,
				timestamp: 2,
			});
			const replyId = session.appendMessage(evalReply());
			const keptId = session.appendMessage({ role: "user", content: "kept", timestamp: 3 });
			session.appendCompaction("Earlier turns.", undefined, keptId, 100);
			// The manager copies the part from the cut here once; a reader that asks for it gets that copy.
			session.getBranchFromCut();
			let taken = 0;
			// The second entry: the manager itself looks at the first one each time it hands out the branch.
			for (const list of [session.getBranchView(), session.getEntriesView()]) {
				const entry = list[1]!;
				Object.defineProperty(list, 1, {
					configurable: true,
					enumerable: true,
					get: () => {
						taken++;
						return entry;
					},
				});
			}
			const read = make();
			const walks = (): number => {
				taken = 0;
				read(session);
				return taken;
			};
			expect(walks()).toBe(1);
			expect(walks()).toBe(0);
			session.appendMessage({ role: "user", content: "next", timestamp: 4 });
			expect(walks()).toBe(0);
			expect(pruneNewestResult(session, 5)).toBeDefined();
			expect(walks()).toBe(0);
			await session.patchEntries([{ entryId: replyId, message: { continued: true } }]);
			expect(walks()).toBe(0);
		});
	}
});

describe("a reader that keeps its answer between turns", () => {
	const written = new Set<string>();
	let ran = 0;
	for (let seed = 1; seed <= SEEDS; seed++) {
		it(`gives what a first read gives after every change: seed ${seed}`, async () => {
			using dir = TempDir.createSync("@omp-turn-readers-");
			const kept = new KeptReaders();
			/** Messages as they were before a change: the branch may hold their keys, no longer their content. */
			const before: AgentMessage[] = [];
			let pruned = 0;
			let edited = 0;
			const kinds = await madeUpSession(seed, dir.path(), async (session, step) => {
				const check = (after: string) => expectFirstReadAnswers(session, kept, after, before.slice(-4));
				// The host lets the keys go after each compaction; the index has to answer the same where nobody does.
				if (step % 2 === 0 && session.getLeafEntry()?.type === "compaction") kept.index.releaseKeys();
				check(`write ${step}`);
				if (step % PRUNE_EVERY === 0) {
					const whole = pruneNewestResult(session, step);
					if (whole) {
						before.push(whole);
						pruned++;
						check(`the prune after write ${step}`);
					}
				}
				if (step % EDIT_EVERY !== 0) return;
				const messages = session.getBranchView().filter(entry => entry.type === "message");
				const reply = messages.findLast(entry => entry.message.role === "assistant");
				if (reply?.message.role !== "assistant") return;
				const clone = session.cloneCurrentSession({ persist: false });
				const cloneKept = new KeptReaders();
				const checkBoth = (after: string) => {
					check(after);
					expectFirstReadAnswers(clone, cloneKept, `${after}, in the clone`, before.slice(-4));
				};
				checkBoth(`the clone after write ${step}`);
				before.push({ ...reply.message });
				await session.patchEntries([
					{ entryId: reply.id, message: { continued: true, content: [{ type: "text", text: `elided ${step}` }] } },
				]);
				checkBoth(`the patch after write ${step}`);
				before.push({ ...reply.message });
				session.updateEntryBody(reply.id, entry => {
					if (entry.type !== "message" || entry.message.role !== "assistant") return;
					const { usage } = entry.message;
					entry.message = {
						...entry.message,
						timestamp: entry.message.timestamp + 1,
						usage: { ...usage, output: usage.output + 1 },
					};
				});
				checkBoth(`the edit after write ${step}`);
				await session.rewriteEntries();
				checkBoth(`the rewrite after write ${step}`);
				await clone.close();
				edited++;
			});
			expect(pruned).toBeGreaterThan(0);
			expect(edited).toBeGreaterThan(0);
			for (const kind of kinds.keys()) written.add(kind);
			ran++;
		}, 120_000);
	}

	afterAll(() => {
		// Few sessions can lack a kind by chance.
		if (ran < 24) return;
		expect(WRITE_KINDS.filter(kind => !written.has(kind))).toEqual([]);
	});

	it("reads no old entry again after an append, a prune or a patch, and starts at the edited entry after an edit", async () => {
		const session = SessionManager.inMemory();
		const firstId = session.appendCustomEntry("system-prompt-digest", "d0");
		session.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "grep",
			content: [{ type: "text", text: "a match" }],
			isError: false,
			timestamp: 1,
		});
		const { index, cache } = new KeptReaders();
		let reads = 0;
		/** Reads of the first entry by those that start again at a changed entry. */
		const readsWhereChanged = (): number => {
			reads = 0;
			session.getLastModelChangeRole();
			session.getLastModelChange();
			session.getUsageStatistics();
			session.getConversationTip();
			hasEvalActivity(session);
			index.sync(session);
			return reads;
		};
		/** Reads of the first entry by all. */
		const readsOfFirst = (): number => {
			const changed = readsWhereChanged();
			reads = 0;
			viewAnswers(session);
			getterAnswers(session);
			cache.read(session.getBranchView(), session.editRevision);
			return changed + reads;
		};
		readsOfFirst();
		Object.defineProperty(session.getEntry(firstId)!, "type", {
			configurable: true,
			enumerable: true,
			get: () => {
				reads++;
				return "custom";
			},
		});

		const replyId = session.appendMessage(evalReply());
		const promptId = session.appendMessage({ role: "user", content: "next", timestamp: 2 });
		expect(readsOfFirst()).toBe(0);

		const whole = pruneNewestResult(session, 3)!;
		expect(readsOfFirst()).toBe(0);
		// The kept index compares with what the entry holds now, not with what it held when it was read.
		const blanked = session.getEntriesView()[1]!;
		if (blanked.type !== "message") throw new Error("expected the tool result");
		expect({ key: index.hasKey(whole), message: index.hasMessage(whole) }).toEqual({ key: true, message: false });
		expect(index.hasMessage(blanked.message)).toBe(true);

		// What a retry leaves on the reply it recovered as the turn ends.
		const stamp = () =>
			session.patchEntries([
				{
					entryId: replyId,
					message: {
						continued: true,
						retryRecovery: {
							kind: "auto-retry",
							status: "recovered",
							attempt: 1,
							recoveredAt: "2026-12-29T00:00:00.000Z",
							recovery: "plain",
							note: "answered on the second try",
						},
					},
				},
			]);
		await stamp();
		expect(readsOfFirst()).toBe(0);

		session.updateEntryBody(promptId, entry => {
			if (entry.type === "message" && entry.message.role === "user") entry.message.content = "edited";
		});
		expect(readsWhereChanged()).toBe(0);
		expect(readsOfFirst()).toBeGreaterThan(0);

		// An announcement that names no entry, or more changes than are remembered, leaves only a read from the start.
		session.notifyBodyMutated();
		expect(readsWhereChanged()).toBeGreaterThan(0);
		expect(readsWhereChanged()).toBe(0);
		for (let change = 0; change < 100; change++) await stamp();
		expect(readsWhereChanged()).toBeGreaterThan(0);
		expect(hasEvalActivity(session)).toBe(true);
	});

	it("sees in a clone what the owner changed in the entries they share", async () => {
		const owner = SessionManager.inMemory();
		owner.appendMessage({ role: "user", content: "start", timestamp: 0 });
		const reply = evalReply();
		const replyId = owner.appendMessage(reply);
		const asked = { ...reply };
		const clone = owner.cloneCurrentSession({ persist: false });
		const index = new TurnPersistenceIndex();
		const inClone = () => {
			index.sync(clone);
			return {
				evalActivity: hasEvalActivity(clone),
				key: index.hasKey(asked),
				message: index.hasMessage(asked),
				output: clone.getUsageStatistics().output,
			};
		};
		expect(inClone()).toEqual({ evalActivity: true, key: true, message: true, output: 5 });

		await owner.patchEntries([{ entryId: replyId, message: { content: [{ type: "text", text: "elided" }] } }]);
		expect(inClone()).toEqual({ evalActivity: false, key: true, message: false, output: 5 });

		owner.updateEntryBody(replyId, entry => {
			if (entry.type !== "message" || entry.message.role !== "assistant") return;
			const { usage } = entry.message;
			entry.message = { ...entry.message, timestamp: 9, usage: { ...usage, output: 50 } };
		});
		expect(inClone()).toEqual({ evalActivity: false, key: false, message: false, output: 50 });
		expect(owner.getUsageStatistics().output).toBe(50);
		await clone.close();
	});
});
