/**
 * Contracts for the helpers deciding which messages still need persisting at a mid-run compaction
 * boundary (they replaced an O(n²) branch rebuild, issue #3629): keys are logical identity, not
 * structural, and the planner reports the first out-of-order violation in one pass.
 */
import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	planTurnPersistence,
	sessionMessagePersistenceKey,
	TurnPersistenceIndex,
} from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";

const TS = 1_700_000_000_000;
const assistant = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
	...createAssistantMessage("hi"),
	timestamp: TS,
	...overrides,
});
const toolResult = (overrides: Partial<ToolResultMessage> = {}): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: "tc-1",
	toolName: "bash",
	content: [{ type: "text", text: "output" }],
	isError: false,
	timestamp: TS,
	...overrides,
});
const key = sessionMessagePersistenceKey;

describe("sessionMessagePersistenceKey", () => {
	test("assistant identity ignores content but covers responseId and stopReason", () => {
		// Streamed/finalized or obfuscated/deobfuscated variants of one turn must never double-persist.
		const base = assistant({ content: [{ type: "text", text: "foo" }], responseId: "resp-1" });
		expect(key(base)).toBeDefined();
		expect(key(assistant({ content: [{ type: "text", text: "foo (deobfuscated)" }], responseId: "resp-1" }))).toBe(
			key(base),
		);
		expect(key({ ...base, responseId: "resp-2" })).not.toBe(key(base));
		expect(key({ ...base, stopReason: "toolUse" })).not.toBe(key(base));
	});

	test("toolResult identity covers toolCallId + toolName at the timestamp, not content", () => {
		const base = toolResult({ content: [{ type: "text", text: "first" }] });
		expect(key(toolResult({ content: [{ type: "text", text: "second" }] }))).toBe(key(base));
		expect(key({ ...base, toolCallId: "tc-100" })).not.toBe(key(base));
		expect(key({ ...base, toolName: "edit" })).not.toBe(key(base));
	});

	test("user identity discriminates on attribution so a hook-injected and a typed user at one instant differ", () => {
		const typed: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "hi" }],
			attribution: "user",
			timestamp: TS,
		};
		expect(key({ ...typed, attribution: "agent" })).not.toBe(key(typed));
		expect(key({ ...typed })).toBe(key(typed));
	});

	test("returns undefined for non-persistent roles", () => {
		expect(key({ role: "hookMessage", timestamp: 1 } as unknown as AgentMessage)).toBeUndefined();
	});
});

describe("planTurnPersistence", () => {
	test.each<[string, Array<string | undefined>, string[], ReturnType<typeof planTurnPersistence>]>([
		["persists everything when nothing is on the branch", ["a", "b", "c"], [], { kind: "ok", toPersist: [0, 1, 2] }],
		["skips persisted messages and keeps order", ["a", "tr-1", "tr-2"], ["a"], { kind: "ok", toPersist: [1, 2] }],
		// Inserting the assistant now would land it after its own tool result.
		["bails on the first gap", ["a", "tr-1", "tr-2"], ["tr-1"], { kind: "out-of-order", messageIndex: 0 }],
		[
			"reports a later violation at its own index",
			["a", "tr-1", "tr-2", "tr-3"],
			["a", "tr-1", "tr-3"],
			{ kind: "out-of-order", messageIndex: 2 },
		],
		["skips undefined (non-persistent) keys silently", ["a", undefined, "c"], ["a"], { kind: "ok", toPersist: [2] }],
		["never re-persists a fully persisted turn", ["a", "b"], ["a", "b"], { kind: "ok", toPersist: [] }],
	])("%s", (_label, turnKeys, persisted, expected) => {
		expect(planTurnPersistence(turnKeys, new Set(persisted))).toEqual(expected);
	});
});

describe("TurnPersistenceIndex", () => {
	test("keeps same-key content variants distinct and notices append, rewrite and branch changes", () => {
		const session = SessionManager.inMemory();
		const index = new TurnPersistenceIndex();
		const first = assistant({ content: [{ type: "text", text: "first" }] });
		const second = { ...first, content: [{ type: "text" as const, text: "second" }] };
		const firstId = session.appendMessage(first);
		index.sync(session);
		expect(index.hasMessage(first)).toBe(true);
		expect(index.hasKey(second)).toBe(true);
		expect(index.hasMessage(second)).toBe(false);

		const secondId = session.appendMessage(second);
		index.sync(session);
		expect(index.hasMessage(second)).toBe(true);
		session.updateEntryBody(secondId, entry => {
			if (entry.type === "message") entry.message = { ...second, content: [{ type: "text", text: "rewritten" }] };
		});
		index.sync(session);
		expect(index.hasMessage(second)).toBe(false);
		session.branch(firstId);
		index.sync(session);
		expect(index.hasMessage(first)).toBe(true);
		expect(index.hasMessage(second)).toBe(false);
	});

	// A copy holds the message object of its original, so an edit of either is one of both. If this regresses, the
	// branch's message at its new time is taken as not stored and written again, and one at the old time as stored.
	describe("over a message an entry shares with its copy", () => {
		const at = (timestamp: number): UserMessage => ({ role: "user", content: "repeat", timestamp });
		const moveTo = (session: SessionManager, id: string, timestamp: number) =>
			session.updateEntryBody(id, entry => {
				if (entry.type === "message") entry.message.timestamp = timestamp;
			});
		/** Copies the entry `id` onto a branch of its own from `root`; returns the copy's id. */
		const copyOnto = (session: SessionManager, root: string, id: string): string => {
			const original = session.getEntry(id);
			if (!original) throw new Error(`Expected the entry ${id}`);
			session.branch(root);
			session.appendEntryCopies([original]);
			const copy = session.getLeafId();
			if (!copy) throw new Error("Expected the copy as the leaf");
			return copy;
		};

		test("finds the one on the branch by its new time after an edit of the other, off the branch", () => {
			const session = SessionManager.inMemory();
			const root = session.appendMessage({ role: "user", content: "root", timestamp: TS });
			const original = session.appendMessage(at(TS + 1));
			const copy = copyOnto(session, root, original);
			const index = new TurnPersistenceIndex();
			const stored = (...times: number[]) => {
				index.sync(session);
				return times.map(time => [index.hasKey(at(time)), index.hasMessage(at(time))]);
			};
			expect(stored(TS + 1, TS + 2)).toEqual([
				[true, true],
				[false, false],
			]);

			moveTo(session, original, TS + 2);
			expect(stored(TS + 1, TS + 2)).toEqual([
				[false, false],
				[true, true],
			]);

			session.branch(original);
			expect(stored(TS + 2, TS + 3)).toEqual([
				[true, true],
				[false, false],
			]);
			moveTo(session, copy, TS + 3);
			expect(stored(TS + 2, TS + 3)).toEqual([
				[false, false],
				[true, true],
			]);
		});

		test("finds a clone's own copy by its new time after the owner edited the original", async () => {
			const owner = SessionManager.inMemory();
			const root = owner.appendMessage({ role: "user", content: "root", timestamp: TS });
			const original = owner.appendMessage(at(TS + 1));
			const clone = owner.cloneCurrentSession({ persist: false });
			copyOnto(clone, root, original);
			const index = new TurnPersistenceIndex();
			index.sync(clone);
			expect(index.hasMessage(at(TS + 1))).toBe(true);

			moveTo(owner, original, TS + 2);
			index.sync(clone);
			expect([index.hasMessage(at(TS + 1)), index.hasMessage(at(TS + 2))]).toEqual([false, true]);
			await clone.close();
		});
	});

	test("indexes only new tail entries and distinguishes terminal error explanations", () => {
		const session = SessionManager.inMemory();
		const original = assistant({ content: [], stopReason: "error", errorMessage: "first attempt" });
		session.appendMessage(original);
		const branch = session.getBranchView();
		const index = new TurnPersistenceIndex();
		index.sync(session);
		const entry = branch[0]!;
		let reads = 0;
		Object.defineProperty(entry, "type", {
			configurable: true,
			get: () => {
				reads++;
				return "message";
			},
		});
		session.appendMessage({ role: "user", content: "next prompt", timestamp: TS + 1 });
		reads = 0;
		index.sync(session);
		expect(reads).toBe(0);
		expect(index.hasMessage(original)).toBe(true);
		expect(index.hasMessage({ ...original, errorMessage: "Retry budget exhausted" })).toBe(false);
		expect(index.hasMessage({ role: "hookMessage", timestamp: TS } as unknown as AgentMessage)).toBe(false);
		Object.defineProperty(entry, "type", { configurable: true, writable: true, value: "message" });
	});

	test("reads a pre-cut body only when its persistence key matches", () => {
		using dir = TempDir.createSync("@omp-cold-persistence-index-");
		const store = ColdEntryStore.open(new BlobStore(dir.path()));
		try {
			const session = SessionManager.inMemory();
			const original = assistant({ content: [{ type: "text", text: "older ".repeat(1_000) }] });
			session.appendMessage(original);
			session.appendMessage({ role: "user", content: "kept", timestamp: TS + 1 });
			const branch = session.getBranchView();
			convertToColdEntry(branch[0]!, () => store);
			const index = new TurnPersistenceIndex();
			const before = store.materializations;
			index.sync({
				getBranchView: () => branch,
				getBranchFromCut: () => branch.slice(1),
				changeCount: session.changeCount,
				firstChangedSince: count => session.firstChangedSince(count),
			});
			expect(index.hasMessage(assistant({ timestamp: TS + 2 }))).toBe(false);
			expect(index.hasKey(original)).toBe(true);
			expect(store.materializations).toBe(before);
			expect(index.hasMessage(original)).toBe(true);
			expect(index.hasMessage({ ...original, content: [{ type: "text", text: "different" }] })).toBe(false);
			expect(store.materializations - before).toBeLessThanOrEqual(1);
		} finally {
			store.close();
		}
	});

	/** Frozen, so its entry keeps no shell of it once cold: whoever still holds the message holds its whole body. */
	const largePrompt = (at: number): AgentMessage => {
		const text = `prompt ${at} ${"body ".repeat(20_000)}`;
		const message: AgentMessage = { role: "user", content: [{ type: "text", text }], timestamp: TS + at };
		return Object.freeze(message);
	};
	const promptEntry = (at: number): SessionEntry => ({
		type: "message",
		id: `prompt-${at}`,
		parentId: at === 0 ? null : `prompt-${at - 1}`,
		timestamp: new Date(TS + at).toISOString(),
		message: largePrompt(at),
	});
	/** The body `entry` gives a reader now. */
	const bodyOf = (entry: SessionEntry): WeakRef<object> => {
		if (entry.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string") {
			throw new Error(`${entry.id} is no prompt with content blocks`);
		}
		return new WeakRef<object>(entry.message.content);
	};

	/** An index that read one prompt before its entry went cold and one after, with the body each entry gave it. */
	function indexAcrossCooling(store: ColdEntryStore) {
		const branch = [promptEntry(0)];
		const index = new TurnPersistenceIndex();
		const sync = () =>
			index.sync({
				getBranchView: () => branch,
				getBranchFromCut: () => branch,
				changeCount: 0,
				firstChangedSince: () => 0,
			});
		sync();
		const bodies = [bodyOf(branch[0]!)];
		const later = promptEntry(1);
		for (const entry of [branch[0]!, later]) expect(convertToColdEntry(entry, () => store)).toBe(true);
		branch.push(later);
		const given = bodyOf(later);
		sync();
		// One body before and after the index's own read: the index was given that one, not a copy nobody tracks.
		expect(bodyOf(later).deref() === given.deref()).toBe(true);
		bodies.push(given);
		return { branch, index, bodies };
	}

	// An index that files messages instead of entries answers every lookup the same, and brings back the memory that
	// cold entries free.
	test("holds no body of a message it read before or after the entry went cold", async () => {
		using dir = TempDir.createSync("@omp-persistence-index-bodies-");
		const store = ColdEntryStore.open(new BlobStore(dir.path()));
		try {
			const { branch, index, bodies } = indexAcrossCooling(store);
			// The store keeps the eight records read last: once twice as many others were read, it holds neither prompt.
			for (let at = 2; at < 18; at++) {
				const other = promptEntry(at);
				expect(convertToColdEntry(other, () => store)).toBe(true);
				bodyOf(other);
			}

			expect(await Promise.all(bodies.map(body => collected(body, COLLECT_DEADLINE_MS)))).toEqual([true, true]);
			expect([0, 1].map(at => index.hasMessage(largePrompt(at)))).toEqual([true, true]);
			// Read last, so the branch, which the index holds weakly, outlives the collections.
			expect(branch.map(isColdEntry)).toEqual([true, true]);
		} finally {
			store.close();
		}
	}, 45_000);
});
