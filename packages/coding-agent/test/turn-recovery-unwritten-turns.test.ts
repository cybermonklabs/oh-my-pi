import { afterEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { journalPlace, TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A content-less failed turn as the agent loop leaves it, with the id the loop gave the turn. */
function failedTurn(timestamp: number, errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		api: "anthropic-messages",
		content: [],
		stopReason: "error",
		errorMessage,
		timestamp,
		turnId: crypto.randomUUID(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

const tempDirs: TempDir[] = [];

afterEach(() => {
	for (const tempDir of tempDirs.splice(0)) tempDir.removeSync();
});

/**
 * A session and the recovery that writes its failed turns. The terminal writer gets the run's settled copy of a turn,
 * another object than the message_end copy whose place was noted: `structuredClone` stands for that copy here.
 */
function fixture(sessionManager = SessionManager.inMemory()) {
	const recovery = new TurnRecovery(
		{
			sessionManager,
			waitForSessionMessagePersistence: async () => {},
			sessionMessageAlreadyPersisted: () => false,
			appendSessionMessage: (message: AssistantMessage) => sessionManager.appendMessage(message),
			withBashBranchTransition: <T>(operation: () => T): T => operation(),
		} as unknown as TurnRecoveryHost,
		{ deferFallbackChainValidation: true },
		sessionManager,
	);
	let timestamp = 1_000;
	const user = (content: string) => sessionManager.appendMessage({ role: "user", content, timestamp: timestamp++ });
	const outside = (text: string) =>
		sessionManager.appendMessage({
			...failedTurn(timestamp++, "unused"),
			content: [{ type: "text", text }],
			stopReason: "stop",
			errorMessage: undefined,
		});
	const write = (turn: AssistantMessage) =>
		recovery.persistTerminalEmptyErrorTurn(structuredClone(turn), {
			owns: () => true,
			place: journalPlace(recovery.storedBranchEnd()),
		});
	return { sessionManager, recovery, user, outside, write };
}

/** Each message on the stored branch: a user input by its text, an assistant turn by its error or its text. */
function rows(sessionManager: SessionManager): string[] {
	return sessionManager.getBranch().flatMap(entry => {
		if (entry.type !== "message") return [];
		const { message } = entry;
		if (message.role === "user") return typeof message.content === "string" ? [message.content] : [];
		if (message.role !== "assistant") return [];
		return [message.errorMessage ?? message.content.map(block => (block.type === "text" ? block.text : "")).join("")];
	});
}

describe("places of unwritten empty turns", () => {
	// Two turns can share a timestamp, a provider, a model and a stop reason, and so a persistence key. Each turn's place
	// is its own: the second turn's failure goes after its own input, not where the first turn's note left it.
	for (const sameKey of [false, true]) {
		it(`keeps two turns' places apart (same persistence key: ${sameKey})`, async () => {
			const { sessionManager, recovery, user, outside, write } = fixture();
			const first = failedTurn(100, "First unfinished error");
			const second = failedTurn(sameKey ? 100 : 101, "Second terminal error");
			expect(sessionMessagePersistenceKey(first) === sessionMessagePersistenceKey(second)).toBe(sameKey);
			user("First input");
			recovery.noteUnwrittenEmptyTurn(first);
			outside("Outside note before the second input");
			user("Second input");
			recovery.noteUnwrittenEmptyTurn(second);
			outside("Outside reply to the second input");
			await write(second);
			expect(rows(sessionManager)).toEqual([
				"First input",
				"Outside note before the second input",
				"Second input",
				"Second terminal error",
				"Outside reply to the second input",
			]);
		});
	}

	// No count of other pending places drops a turn's place: its failure still goes before the outside reply.
	for (const pending of [32, 33]) {
		it(`keeps a pending turn's place among ${pending} pending places`, async () => {
			const { sessionManager, recovery, user, outside, write } = fixture();
			user("Input");
			const target = failedTurn(0, "Delayed terminal error");
			recovery.noteUnwrittenEmptyTurn(target);
			outside("Outside reply");
			for (let index = 1; index < pending; index++) {
				recovery.noteUnwrittenEmptyTurn(failedTurn(index, `Other unfinished error ${index}`));
			}
			await write(target);
			expect(rows(sessionManager)).toEqual(["Input", "Delayed terminal error", "Outside reply"]);
		});
	}

	it("writes no failed turn after a newer input stored past the decision's place", async () => {
		const { sessionManager, recovery, user, outside } = fixture();
		user("Input");
		const target = failedTurn(0, "Superseded terminal error");
		recovery.noteUnwrittenEmptyTurn(target);
		outside("Outside reply");
		const guard = { owns: () => true, place: journalPlace(recovery.storedBranchEnd()) };
		user("Newer input");
		await recovery.persistTerminalEmptyErrorTurn(structuredClone(target), guard);
		expect(rows(sessionManager)).toEqual(["Input", "Outside reply", "Newer input"]);
	});

	// A place leaves only with its turn: when the turn is written, when its run is over and nothing can write it any
	// more, or when the conversation changes. A turn whose run goes on keeps its place.
	it("drops a turn's place when the turn is written, and only that place", async () => {
		const { recovery, user, write } = fixture();
		user("Input");
		const target = failedTurn(0, "Written terminal error");
		recovery.noteUnwrittenEmptyTurn(target);
		recovery.noteUnwrittenEmptyTurn(failedTurn(1, "Other unfinished error"));
		await write(target);
		expect(recovery.unwrittenEmptyTurnPlaceCount).toBe(1);
	});

	it("drops the place of a turn never written once its run is over, and the rest when the conversation changes", async () => {
		const { sessionManager, recovery, user, outside } = fixture();
		user("Input");
		const refused = failedTurn(0, "Refused terminal error");
		recovery.noteUnwrittenEmptyTurn(refused);
		outside("Outside reply");
		const guard = { owns: () => true, place: journalPlace(recovery.storedBranchEnd()) };
		user("Newer input");
		recovery.noteUnwrittenEmptyTurn(failedTurn(1, "Error of a run still going"));
		await recovery.persistTerminalEmptyErrorTurn(structuredClone(refused), guard);
		expect(rows(sessionManager)).toEqual(["Input", "Outside reply", "Newer input"]);
		const counts = [recovery.unwrittenEmptyTurnPlaceCount];
		// The refused turn's run is over: its end routine names the turn by its settled copy.
		recovery.retireRunTurns([structuredClone(refused)]);
		counts.push(recovery.unwrittenEmptyTurnPlaceCount);
		recovery.retireAllTurns();
		counts.push(recovery.unwrittenEmptyTurnPlaceCount);
		expect(counts).toEqual([2, 1, 0]);
	});

	// A run's messages can be stored while its end routine still runs, and that routine can still write the run's failed
	// turn: the place stays until the routine is over, and the late write goes in it, before the outside reply.
	it("keeps the place of an ended run's turn while its end routine can still write it", async () => {
		const { sessionManager, recovery, user, outside, write } = fixture();
		user("Input");
		const target = failedTurn(0, "Terminal error its end writes late");
		recovery.noteUnwrittenEmptyTurn(target);
		outside("Outside reply");
		const end = recovery.beginRunEnd(undefined);
		recovery.retireRunTurns([structuredClone(target)]);
		const whileLive = recovery.unwrittenEmptyTurnPlaceCount;
		await write(target);
		await recovery.endRunEnd(end);
		expect({ whileLive, rows: rows(sessionManager), after: recovery.unwrittenEmptyTurnPlaceCount }).toEqual({
			whileLive: 1,
			rows: ["Input", "Terminal error its end writes late", "Outside reply"],
			after: 0,
		});
	});

	// The id is a field of the turn, so the stored copy keeps it: the session file read again holds the failed turn in
	// its own place, under the id the live turn had.
	it("keeps the turn's id and place in the session file read again", async () => {
		const tempDir = TempDir.createSync("@pi-unwritten-turn-places-");
		tempDirs.push(tempDir);
		const { sessionManager, recovery, user, outside, write } = fixture(
			SessionManager.create(tempDir.path(), tempDir.path()),
		);
		user("Input");
		const target = failedTurn(0, "Stored terminal error");
		recovery.noteUnwrittenEmptyTurn(target);
		outside("Outside reply");
		await write(target);
		await sessionManager.flush();
		const reopened = await SessionManager.open(sessionManager.getSessionFile()!, tempDir.path());
		try {
			const ids: (string | undefined)[] = [];
			for (const entry of reopened.getBranch()) {
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				if (entry.message.stopReason === "error") ids.push(entry.message.turnId);
			}
			expect({ rows: rows(reopened), ids }).toEqual({
				rows: ["Input", "Stored terminal error", "Outside reply"],
				ids: [target.turnId],
			});
		} finally {
			await reopened.close();
			await sessionManager.close();
		}
	});
});
