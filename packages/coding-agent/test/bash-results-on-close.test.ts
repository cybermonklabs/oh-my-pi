/**
 * A session that closes with Bash results still queued (one the store refused once, and the ones after it) writes
 * them to its journal in order, as an explicit flush does, and names each one it cannot write in an error notice
 * before the close returns. The session, its Bash queue and its file-backed journal are real; only the store's
 * refusal is injected.
 */
import { expect, it, vi } from "bun:test";
import type { BashResult } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { logger } from "@oh-my-pi/pi-utils";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

const FIRST = "first queued Bash command";
const SECOND = "second queued Bash command";
const REFUSAL = "Entry close-missing-entry not found";

function bashResult(text: string): BashResult {
	return {
		output: text,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: text.length,
		outputLines: 1,
		outputBytes: text.length,
	};
}

/** Records `command` while the session reads as streaming, so the result is queued rather than written. */
function queueBashResult(session: AgentSession, command: string) {
	const streaming = Object.getOwnPropertyDescriptor(session, "isStreaming");
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
	try {
		session.recordBashResult(command, bashResult(command));
	} finally {
		if (streaming) Object.defineProperty(session, "isStreaming", streaming);
		else Reflect.deleteProperty(session, "isStreaming");
	}
}

type Store = {
	/** Whether the store refuses an append of this command (each time it is tried). */
	refuses(command: string, tries: number): boolean;
	/** Called after each Bash result the store writes. */
	afterWrite?(command: string): void;
};

/**
 * Seeds a file-backed session, queues the two Bash results, has a navigation's flush try the first one (the store
 * refuses it, the navigation's summary is aborted, and the result stays queued), runs `beforeClose`, closes the
 * session, and reads what the journal holds and what the session's error notices named.
 */
async function closeWithQueuedBashResults(store: Store, beforeClose?: (session: AgentSession) => Promise<void>) {
	const fixture = await createTestSession();
	const { session, sessionManager } = fixture;
	try {
		sessionManager.appendMessage(userMsg("seed"));
		const target = sessionManager.appendMessage(assistantMsg("target"));
		const leaf = sessionManager.appendMessage(userMsg("the branch being left"));
		await session.flushToDisk();
		const file = sessionManager.getSessionFile();
		if (!file || !(await Bun.file(file).exists())) throw new Error("UNKNOWN: the session has no journal file");
		for (const command of [FIRST, SECOND]) queueBashResult(session, command);
		expect(session.hasPendingBashMessages, "UNKNOWN: no Bash result was queued").toBe(true);
		const warnings = vi.spyOn(logger, "warn");
		const tries = new Map<string, number>();
		const recorded: string[] = [FIRST, SECOND];
		const append = sessionManager.appendMessage.bind(sessionManager);
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role !== "bashExecution") return append(message);
			const tried = (tries.get(message.command) ?? 0) + 1;
			tries.set(message.command, tried);
			if (tried === 1 && message.command === FIRST) session.abortBranchSummary();
			if (store.refuses(message.command, tried)) {
				return sessionManager.appendMessageToBranch(message, "close-missing-entry");
			}
			const id = append(message);
			store.afterWrite?.(message.command);
			return id;
		});
		expect(await session.navigateTree(target, { summarize: true })).toEqual({ cancelled: true, aborted: true });
		expect(sessionManager.getLeafId()).toBe(leaf);
		expect([...tries.keys()], "UNKNOWN: the navigation's flush did not try the first result").toEqual([FIRST]);
		expect(session.hasPendingBashMessages, "UNKNOWN: the refused result was not kept").toBe(true);
		expect(
			warnings.mock.calls.some(([message]) => message.includes("stays queued for the next flush")),
			"UNKNOWN: the store's refusal was not the one the flush keeps",
		).toBe(true);
		await beforeClose?.(session);
		const named: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "error" && event.source === "bash") named.push(event.message);
		});
		const close = await session.dispose().then(
			() => "closed",
			(error: unknown) => String(error),
		);
		const journal = (await Bun.file(file).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(
			journal.some(entry => entry.type === "message" && entry.id === leaf),
			"UNKNOWN: the journal read holds no seeded entry",
		).toBe(true);
		const saved = journal.flatMap(entry =>
			entry.type === "message" && entry.message?.role === "bashExecution" ? [entry.message.command] : [],
		);
		return { close, saved, named, recorded };
	} finally {
		vi.restoreAllMocks();
		await fixture.cleanup();
	}
}

/** A store that refuses only the first result's first append. */
const refusesOnce: Store = { refuses: (command, tries) => command === FIRST && tries === 1 };

it("control: a flush before the close writes both queued Bash results, in order", async () => {
	const row = await closeWithQueuedBashResults(refusesOnce, session => session.flushToDisk());
	expect(row).toMatchObject({ close: "closed", saved: [FIRST, SECOND], named: [] });
});

it("a close after one refusal writes both queued Bash results, in order", async () => {
	const row = await closeWithQueuedBashResults(refusesOnce);
	expect(row).toMatchObject({ close: "closed", saved: [FIRST, SECOND], named: [] });
});

it("a close names, before it returns, a queued Bash result the store refuses again, and writes the next one", async () => {
	const row = await closeWithQueuedBashResults({ refuses: command => command === FIRST });
	expect(row).toMatchObject({ close: "closed", saved: [SECOND] });
	expect(row.named).toEqual([expect.stringContaining(FIRST)]);
	expect(row.named[0]).toContain(REFUSAL);
});

it("a close names the Bash results still queued when its flushes run out", async () => {
	// Each result the store writes queues one more (at most 50), so the close's flushes cannot empty the queue.
	let session: AgentSession | undefined;
	let arrivals = 0;
	const recorded: string[] = [];
	const row = await closeWithQueuedBashResults(
		{
			refuses: (command, tries) => command === FIRST && tries === 1,
			afterWrite: () => {
				if (!session || arrivals >= 50) return;
				const command = `Bash command ${++arrivals} that arrived during the close`;
				recorded.push(command);
				queueBashResult(session, command);
			},
		},
		async opened => {
			session = opened;
		},
	);
	expect(row.close).toBe("closed");
	const named = recorded.filter(command => row.named.some(message => message.includes(command)));
	expect(named.length, "the close named no result it left queued").toBeGreaterThan(0);
	expect(arrivals, "UNKNOWN: the arrivals ran out before the close's flushes did").toBeLessThan(50);
	expect([...row.saved, ...named]).toEqual([...row.recorded, ...recorded]);
	expect(row.named).toHaveLength(named.length);
});
