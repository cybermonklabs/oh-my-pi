import { expect, it, spyOn } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({});

function setup() {
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
	const { session } = h.create({ sessionManager, settings: {}, systemPrompt: [] });
	session.subscribe(() => {});
	return {
		session,
		sessionManager,
		/** Emit `message_end` for `message`, let persistence settle, and return the branch's message entries. */
		async persist(message: AgentMessage) {
			session.agent.emitExternalEvent({ type: "message_end", message });
			await sessionManager.flush();
			for (let i = 0; i < 5; i++) await Promise.resolve();
			return sessionManager.getBranch().filter(e => e.type === "message");
		},
	};
}

const user = (text: string, timestamp: number): AgentMessage => ({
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

it("caches missing-key checks across a growing branch", async () => {
	const { sessionManager, persist } = setup();
	const getBranch = spyOn(sessionManager, "getBranchFromCut");
	for (let i = 0; i < 25; i++) await persist(user(`Cache perf ${i}`, 2000 + i));
	expect(getBranch).toHaveBeenCalledTimes(1);
	getBranch.mockRestore();
	expect(sessionManager.getBranch().filter(e => e.type === "message")).toHaveLength(25);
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
