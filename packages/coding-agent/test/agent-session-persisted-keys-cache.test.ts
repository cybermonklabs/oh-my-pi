import { expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({});

function setup(sessionManager = SessionManager.create(h.dir.path(), h.dir.path())) {
	const { session } = h.create({ sessionManager, settings: {}, systemPrompt: [] });
	session.subscribe(() => {});
	return {
		session,
		sessionManager,
		/** Emit `message_end` for `message`, let persistence settle, and return the branch's message entries. */
		async persist(message: AgentMessage) {
			session.agent.emitExternalEvent({ type: "message_end", message });
			await session.waitForIdle();
			return sessionManager.getBranch().filter(e => e.type === "message");
		},
	};
}

const user = (text: string, timestamp: number): UserMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

it("does not duplicate a message on re-persist attempts", async () => {
	const { persist } = setup();
	const msg = user("Hello cache", 1000);
	expect(await persist(msg)).toHaveLength(1);
	expect(await persist(msg)).toHaveLength(1);
});

it("deduplicates compacted history without rescanning it on new messages", async () => {
	const { sessionManager, persist } = setup();
	const text = "root".repeat(1024);
	let reads = 0;
	const root = sessionManager.appendMessage({
		...user(text, 1000),
		get timestamp() {
			reads++;
			return 1000;
		},
	});
	const [, kept] = await persist(createAssistantMessage("warm"));
	await sessionManager.flush();
	reads = 0;
	for (let i = 0; i < 25; i++) {
		if (i % 2 === 0) sessionManager.appendCustomEntry("tool-execution-start");
		await persist(user(`result ${i}`, 2000 + i));
	}
	expect(reads).toBe(0);

	sessionManager.appendCompaction("summary", undefined, kept.id, 100);
	const after = await persist(user("after compaction", 4000));
	expect(reads).toBe(0);
	expect(after.at(-1)?.message.timestamp).toBe(4000);
	expect(await persist(user(text, 1000))).toHaveLength(after.length);

	sessionManager.branch(root);
	reads = 0;
	await persist(user("after rewind", 5000));
	expect(reads).toBeGreaterThan(0);
});

it("indexes intervening direct appends without dropping same-key content variants", async () => {
	const { sessionManager, persist } = setup(SessionManager.inMemory(h.dir.path()));
	sessionManager.appendMessage(user("root", 1));
	await persist(user("warm", 2));
	const external = user("direct append", 3);
	sessionManager.appendMessage(external);
	sessionManager.appendCustomEntry("metadata");
	expect(await persist({ ...external })).toHaveLength(3);
	expect(await persist(user("same key, different content", 3))).toHaveLength(4);
});

it("finds duplicates on a sibling branch even when the old branch was the same length", async () => {
	const { sessionManager, persist } = setup(SessionManager.inMemory(h.dir.path()));
	const root = sessionManager.appendMessage(user("root", 1));
	const sibling = user("sibling", 2);
	const siblingId = sessionManager.appendMessage(sibling);
	sessionManager.branch(root);
	const old = user("old", 3);
	await persist(old);
	expect(await persist(old)).toHaveLength(2);
	sessionManager.branch(siblingId);
	expect((await persist(sibling)).map(e => e.message.timestamp)).toEqual([1, 2]);
	expect((await persist(old)).map(e => e.message.timestamp)).toEqual([1, 2, 3]);
});

it("refreshes keys after an in-place rewrite without a leaf change", async () => {
	const { sessionManager, persist } = setup(SessionManager.inMemory(h.dir.path()));
	const original = user("edited", 1);
	sessionManager.appendMessage(original);
	expect(await persist(original)).toHaveLength(1);
	original.timestamp = 2;
	await sessionManager.rewriteEntries();
	expect(await persist(user("edited", 2))).toHaveLength(1);
});

it("reindexes a reload of the same file and leaf", async () => {
	const { sessionManager, persist } = setup();
	const original = user("on disk", 1);
	sessionManager.appendMessage(original);
	const reply = createAssistantMessage("reply");
	const leaf = sessionManager.appendMessage(reply);
	await sessionManager.flush();

	// Warm the index with a local edit that a reload discards.
	original.timestamp = 2;
	await persist(reply);
	await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
	expect(sessionManager.getLeafId()).toBe(leaf);
	expect(await persist(user("on disk", 1))).toHaveLength(2);
});

it("reflects the NEW branch after a rewind (stale cache would wrongly skip)", async () => {
	const { session, sessionManager, persist } = setup();
	await persist(createAssistantMessage("Msg 1"));
	const msg2 = user("Msg 2", 1002);
	const entries = await persist(msg2);
	expect(entries).toHaveLength(2);

	expect((await session.navigateTree(entries[0].id, { summarize: false })).cancelled).toBe(false);
	await sessionManager.flush();
	const rewound = sessionManager.getBranch().filter(e => e.type === "message");
	expect(rewound.map(e => e.message.role)).toEqual(["assistant"]);

	// A cache not invalidated on rewind would remember msg2 and skip it.
	expect((await persist(msg2)).map(e => e.message.role)).toEqual(["assistant", "user"]);
});

// If this regresses, the first message after a write off the branch (a late usage record, a message written under
// an earlier entry) walks or rescans the whole branch: the write leaves the leaf where it was but drops the branch
// view, so the persistence check builds the view again from the leaf back to the root (each entry's `parentId`), or
// it keeps the view but rebuilds its key index (a new body revision), which reads the view again from its start.
// Each read of an older entry's parent or of an older slot of the view counts. A budget of one of each at each of
// two sizes fails a walk or a rescan and still leaves room for a single lookup that does not grow with the branch.
async function offBranchReads(kind: "message" | "usage", olderRecords: number) {
	const { session, sessionManager, persist } = setup();
	const root = sessionManager.appendMessage(user("Root", 100));
	for (let i = 0; i < olderRecords; i++) sessionManager.appendCustomEntry("older-record", i);
	await persist(user("Warm", 200));
	const view = sessionManager.getBranchView();
	const older = view.slice(0, -1);
	let parentReads = 0;
	let slotReads = 0;
	older.forEach((entry, slot) => {
		const parentId = entry.parentId;
		Object.defineProperty(entry, "parentId", {
			configurable: true,
			enumerable: true,
			get: () => {
				parentReads++;
				return parentId;
			},
		});
		Object.defineProperty(view, slot, {
			configurable: true,
			enumerable: true,
			get: () => {
				slotReads++;
				return entry;
			},
		});
	});
	const measured = { parentReads: -1, slotReads: -1 };
	try {
		const leaf = sessionManager.getLeafId();
		let written: string | undefined;
		if (kind === "message") written = sessionManager.appendMessageToBranch(user("Off the branch", 250), root);
		else {
			const late = createAssistantMessage("Late");
			written = sessionManager.appendModelUsage(
				{
					purpose: "test",
					role: "assistant",
					api: late.api,
					provider: late.provider,
					model: late.model,
					usage: late.usage,
					stopReason: late.stopReason,
				},
				{ sessionId: sessionManager.getSessionId(), parentId: root },
			);
		}
		expect(written).toBeDefined();
		expect(sessionManager.getEntry(written!)).toMatchObject({
			type: kind === "message" ? "message" : "model_usage",
			parentId: root,
		});
		expect(sessionManager.getLeafId()).toBe(leaf);
		parentReads = 0;
		slotReads = 0;
		session.agent.emitExternalEvent({ type: "message_end", message: user("Next", 300) });
		await session.waitForIdle();
		// Read the counts before anything here reads the branch.
		measured.parentReads = parentReads;
		measured.slotReads = slotReads;
	} finally {
		older.forEach((entry, slot) => {
			const parentId = entry.parentId;
			Object.defineProperty(entry, "parentId", {
				configurable: true,
				enumerable: true,
				writable: true,
				value: parentId,
			});
			Object.defineProperty(view, slot, { configurable: true, enumerable: true, writable: true, value: entry });
		});
	}
	return {
		...measured,
		// The check reads the same view, extended in place by the new message.
		viewKept: sessionManager.getBranchView() === view,
		timestamps: sessionManager
			.getBranch()
			.filter(entry => entry.type === "message")
			.map(entry => entry.message.timestamp),
	};
}

it.each(["message", "usage"] as const)(
	"covers the next message after a write off the branch (%s) without walking the branch",
	async kind => {
		const small = await offBranchReads(kind, 64);
		const large = await offBranchReads(kind, 256);
		expect(small.parentReads).toBeLessThanOrEqual(1);
		expect(small.slotReads).toBeLessThanOrEqual(1);
		expect(large.parentReads).toBeLessThanOrEqual(1);
		expect(large.slotReads).toBeLessThanOrEqual(1);
		for (const run of [small, large]) {
			expect(run.viewKept).toBe(true);
			expect(run.timestamps).toEqual([100, 200, 300]);
		}
	},
);
