import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import type { HindsightMessage } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { hindsightConfig } from "./helpers/ucodingagen25";
import { logger } from "@oh-my-pi/pi-utils";
import {
	arrival,
	cleanUp,
	entryIdOf,
	FakeBank,
	heldRequest,
	messageTexts,
	newSession,
	otherSession,
	Process,
	startClock,
	stopClock,
	switchTo,
	tempDir,
	turn,
} from "./hindsight-retain-harness";

const sessionId = "test-session";
const bankId = "test-bank";

function sessionState(stored: HindsightMessage[] = []) {
	const client = new HindsightApi({ baseUrl: "http://localhost" });
	const createBank = spyOn(client, "createBank").mockResolvedValue({});
	const retain = spyOn(client, "retain").mockResolvedValue({});
	const session = {
		sessionId,
		sessionManager: {
			getEntriesView: () =>
				stored.map(({ role, content }) => ({
					type: "message",
					message: { role, content: role === "assistant" ? [{ type: "text", text: content }] : content },
				})),
		},
	} as unknown as AgentSession;
	const state = new HindsightSessionState({
		sessionId,
		client,
		bankId,
		session,
		config: hindsightConfig(),
		banksSet: new Set(),
	});
	return { state, retain, createBank };
}

const messages = (...parts: string[]): HindsightMessage[] =>
	parts.map((content, index) => ({ role: index % 2 ? "assistant" : "user", content }));
const u = (text: string) => `[role: user]\n${text}\n[user:end]`;
const a = (text: string) => `[role: assistant]\n${text}\n[assistant:end]`;

const first = messages("first question", "first answer");
const firstBlocks = [u("first question"), a("first answer")];

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Hindsight incremental full-session retention cache", () => {
	it.each([
		{
			name: "append",
			before: first,
			after: messages("first question", "first answer", "second question"),
			blocks: [...firstBlocks, u("second question")],
		},
		{
			name: "rewind",
			before: messages("first question", "first answer", "obsolete"),
			after: first,
			blocks: firstBlocks,
		},
		{
			name: "rewritten boundary",
			before: first,
			after: messages("first question", "replacement", "next"),
			blocks: [firstBlocks[0], a("replacement"), u("next")],
		},
		{
			name: "rewritten prefix with the same boundary",
			before: first,
			after: messages("changed", "first answer", "next"),
			blocks: [u("changed"), firstBlocks[1], u("next")],
		},
	])("retains the current branch after $name", async ({ before, after, blocks }) => {
		const { state, retain } = sessionState();
		await state.retainSession(before);
		expect(retain).toHaveBeenCalledTimes(1);
		await state.retainSession(after);
		expect(retain).toHaveBeenCalledTimes(2);
		expect(retain.mock.calls[1]?.slice(0, 2)).toEqual([bankId, blocks.join("\n\n")]);
		if (after.length < before.length) {
			await state.retainSession([...after, ...messages("new branch")]);
			expect(retain.mock.calls[2]?.[1]).toBe([...blocks, u("new branch")].join("\n\n"));
		}
	});

	it("resends the same transcript on forced retention with no new messages", async () => {
		const { state, retain } = sessionState(first);
		await state.retainSession(first);
		await state.forceRetainCurrentSession();
		expect(retain.mock.calls.map(([id, transcript]) => [id, transcript])).toEqual([
			[bankId, firstBlocks.join("\n\n")],
			[bankId, firstBlocks.join("\n\n")],
		]);
	});

	it("names the session it read in a retain that waits for its bank, though the session changes meanwhile", async () => {
		const { state, retain, createBank } = sessionState();
		const bank = Promise.withResolvers<Record<string, unknown>>();
		createBank.mockReturnValueOnce(bank.promise);
		const sent = state.retainSession(first);
		state.setSessionId("next-session");
		bank.resolve({});
		await sent;
		expect(retain).toHaveBeenCalledTimes(1);
		expect(retain.mock.calls[0]?.[2]).toMatchObject({ documentId: sessionId, metadata: { session_id: sessionId } });
	});

	it("rebuilds when only the retained prefix timestamp changes", async () => {
		const { state, retain } = sessionState();
		const original = "2026-08-17T10:00:00.000Z";
		const revised = "2026-08-17T09:00:00.000Z";
		const [question, answer] = first;
		await state.retainSession([{ ...question, timestamp: original }, answer]);
		await state.retainSession([{ ...question, timestamp: revised }, answer, ...messages("next")]);
		expect(retain).toHaveBeenCalledTimes(2);
		expect(retain.mock.calls[0]?.[1]).toContain(`[timestamp: ${original}]`);
		const transcript = retain.mock.calls[1]?.[1];
		expect(transcript).toContain(`[timestamp: ${revised}]`);
		expect(transcript).not.toContain(original);
		expect(transcript).toEndWith(u("next"));
	});
});

describe("Hindsight full-session retain overtaken by a session switch or a conversation reset", () => {
	beforeEach(startClock);
	afterEach(async () => {
		stopClock();
		await cleanUp();
	});

	// A turn end's retain extends the cache of the session's entries, and `/memory enqueue` sends the messages whole:
	// each records the cache and the retain position in its own place. A switch takes another session; a reset keeps
	// this one, and its id; a rekey keeps the conversation under a fresh provider session id, as a fresh session does.
	const RUNS: [consumer: "auto" | "forced", change: "switch" | "reset" | "rekey"][] = [
		["auto", "switch"],
		["forced", "switch"],
		["auto", "reset"],
		["forced", "reset"],
		["auto", "rekey"],
	];

	it.each(RUNS)(
		"a held %s retain overtaken by a %s goes out for the session it read and keeps the tracking that change set",
		async (consumer, change) => {
			const dir = tempDir();
			const bank = new FakeBank();
			const otherFile = await otherSession(dir);
			const omp = new Process(newSession(dir), bank, { retainMode: "full-session", retainEveryNTurns: 2 });
			const readId = omp.state.sessionId;
			omp.userTurn("question one");
			omp.userTurn("question two");
			const held = bank.next("store-and-hold");
			const retain = consumer === "forced" ? omp.enqueue() : omp.endTurn();
			await arrival(held, "the full-session retain");
			if (change === "switch") await switchTo(omp, otherFile);
			else if (change === "reset") omp.state.resetConversationTracking();
			else omp.state.setSessionId("fresh-provider-session");
			const changed = omp.state.conversationTracking();
			held.release();
			await retain;

			// The request went out as it was built, for the session it read, and its document stays that session's.
			expect(heldRequest(held).documentId).toBe(readId);
			expect(heldRequest(held).metadata?.session_id).toBe(readId);
			expect(messageTexts(bank.documents.get(readId) ?? "")).toEqual([...turn("one"), ...turn("two")]);
			// Its answer, after the change, moves neither the cache nor the retain position the change set.
			expect(omp.state.conversationTracking()).toEqual(changed);
			// With no turn retained, the transcript the state follows now is due at its next turn end, and goes whole.
			if (change === "switch") omp.userTurn("question in other");
			await omp.endTurn();
			expect(bank.requests).toHaveLength(2);
			expect(bank.requests[1]?.documentId).toBe(omp.state.sessionId);
			expect(messageTexts(bank.requests[1]?.transcript ?? "")).toEqual(
				change === "switch"
					? ["other question", "reply to other question", ...turn("in other")]
					: [...turn("one"), ...turn("two")],
			);
			await omp.exit();
		},
	);

	it("a public retainSession held across a reset of the same session keeps the tracking the reset set, so the next one sends the messages whole again", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, { retainMode: "full-session" });
		const messages: HindsightMessage[] = [
			{ role: "user", content: "hello first turn" },
			{ role: "assistant", content: "hi there first response" },
		];
		const held = bank.next("store-and-hold");
		const retain = omp.state.retainSession(messages);
		await arrival(held, "the public retain");
		omp.state.resetConversationTracking();
		const reset = omp.state.conversationTracking();
		held.release();
		await retain;

		expect(heldRequest(held).documentId).toBe(omp.state.sessionId);
		expect(omp.state.conversationTracking()).toEqual(reset);
		// The reset dropped the cache the held retain would have extended: the same messages go again, whole.
		await omp.state.retainSession(messages);
		expect(bank.requests.map(request => messageTexts(request.transcript))).toEqual([
			["hello first turn", "hi there first response"],
			["hello first turn", "hi there first response"],
		]);
		await omp.exit();
	});
});

describe("Hindsight full-session retain that fails", () => {
	beforeEach(startClock);
	afterEach(async () => {
		stopClock();
		await cleanUp();
	});

	const consumers = ["auto", "forced"] as const;

	it.each(consumers)(
		"a %s retain the bank fails keeps the tracking as it was, and the next one sends the whole transcript",
		async consumer => {
			const bank = new FakeBank();
			const omp = new Process(newSession(tempDir()), bank, { retainMode: "full-session" });
			const run = () => (consumer === "forced" ? omp.enqueue() : omp.endTurn());
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			omp.userTurn("question one");
			const before = omp.state.conversationTracking();
			bank.next("status:503");
			await run();
			expect(bank.sent()).toEqual([]);
			expect(omp.state.conversationTracking()).toEqual(before);

			omp.userTurn("question two");
			await run();
			expect(bank.sent()).toEqual([[...turn("one"), ...turn("two")]]);
			expect(omp.state.lastRetainedTurn).toBe(2);
			await omp.exit();
		},
	);

	it.each(consumers)(
		"a %s retain that fails while others wait lets one retain run for them all, and every caller settles",
		async consumer => {
			const bank = new FakeBank();
			const omp = new Process(newSession(tempDir()), bank, { retainMode: "full-session" });
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			omp.userTurn("question one");
			const arrived = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			bank.onRequest = async () => {
				bank.onRequest = undefined;
				arrived.resolve();
				await release.promise;
				throw new Error("the held send failed");
			};
			const first = consumer === "forced" ? omp.enqueue() : omp.endTurn();
			await arrived.promise;
			const waiters = [first, omp.endTurn(), omp.enqueue()];
			release.resolve();
			await Promise.all(waiters);

			expect(bank.requests).toHaveLength(2);
			expect(bank.sent()).toEqual([turn("one")]);
			expect(omp.state.lastRetainedTurn).toBe(1);
			await omp.exit();
		},
	);
});

it("a full-session retain sends a covered answer as it was patched before a compaction of the same process", async () => {
	const bank = new FakeBank();
	const omp = new Process(newSession(tempDir()), bank, { retainMode: "full-session" });
	const { sessionManager } = omp;
	try {
		omp.userTurn("question one");
		await omp.endTurn();
		const answer = entryIdOf(sessionManager, "reply to question one");
		await sessionManager.patchEntries([
			{ entryId: answer, message: { content: [{ type: "text", text: "patched reply" }] } },
		]);
		omp.userTurn("question two");
		sessionManager.appendCompaction("summary", undefined, entryIdOf(sessionManager, "question two"), 100);
		omp.userTurn("question three");
		await omp.endTurn();

		expect(bank.sent()).toEqual([
			turn("one"),
			["question one", "patched reply", ...turn("two"), ...turn("three")],
		]);
	} finally {
		await omp.exit();
		stopClock();
		await cleanUp();
	}
});
