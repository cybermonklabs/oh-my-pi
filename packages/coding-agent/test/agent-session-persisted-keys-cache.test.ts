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
<<<<<<< HEAD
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
||||||| 571236a1085b
	const getBranch = spyOn(sessionManager, "getBranchView");
	for (let i = 0; i < 25; i++) await persist(user(`Cache perf ${i}`, 2000 + i));
	expect(getBranch).toHaveBeenCalledTimes(1);
	getBranch.mockRestore();
	expect(sessionManager.getBranch().filter(e => e.type === "message")).toHaveLength(25);
=======
	const getBranch = spyOn(sessionManager, "getBranchFromCut");
	for (let i = 0; i < 25; i++) await persist(user(`Cache perf ${i}`, 2000 + i));
	expect(getBranch).toHaveBeenCalledTimes(1);
	getBranch.mockRestore();
	expect(sessionManager.getBranch().filter(e => e.type === "message")).toHaveLength(25);
>>>>>>> 899836acd5f0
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

// If this regresses, a message persisted before a compaction's cut that reaches persistence again after it is
// appended a second time, so the transcript and every context rebuilt from it repeat the message.
it("recognizes a message from before a compaction's cut as persisted", async () => {
	const { sessionManager, persist } = setup();
	const early = user("Before the cut", 3000);
	await persist(early);
	await persist(user("Kept", 3001));
	const keptId = sessionManager
		.getBranch()
		.filter(entry => entry.type === "message")
		.at(-1)!.id;
	sessionManager.appendCompaction("Earlier turns.", undefined, keptId, 100);

	await persist(early);
	// Stamped like the message before the cut, but another message: it is persisted.
	await persist({ role: "developer", content: "Same millisecond, another turn", timestamp: 3000 });

	const messages = sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
	expect(messages.map(message => [message.role, message.timestamp])).toEqual([
		["user", 3000],
		["user", 3001],
		["developer", 3000],
	]);
});
