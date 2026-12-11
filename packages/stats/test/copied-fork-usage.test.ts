import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getFileOffsets, getRecentRequests, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import * as parser from "@oh-my-pi/omp-stats/parser";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import { getSessionsDir, getStatsDbPath, logger } from "@oh-my-pi/pi-utils";
import type { MessageStatsInput } from "@oh-my-pi/omp-stats/types";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { BtwAssistantMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { createTestSession, disposeTestSessions } from "../../coding-agent/test/helpers/t-agent-session-7";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-copied-fork-");

const timestamp = "2026-08-31T10:00:00.000Z";
const original = {
	type: "model_usage",
	id: "original-usage",
	parentId: null,
	timestamp,
	purpose: "cache-warm",
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-haiku-4-5",
	usage: {
		input: 3,
		output: 1,
		cacheRead: 4096,
		cacheWrite: 0,
		totalTokens: 4100,
		cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0, total: 0.06 },
	},
};
const firstCopy = { ...original, id: "recovery-copy", copyOf: original.id };
const secondCopy = { ...firstCopy, id: "second-copy", parentId: firstCopy.id };

async function writeSession(file: string, entries: unknown[], parentSession?: string): Promise<void> {
	await Bun.write(
		file,
		[{ type: "session", version: 3, id: file, cwd: "/example/project", timestamp, parentSession }, ...entries]
			.map(entry => JSON.stringify(entry))
			.join("\n") + "\n",
	);
}

function totals() {
	const overall = getOverallStats();
	return {
		requests: overall.totalRequests,
		input: overall.totalInputTokens,
		output: overall.totalOutputTokens,
		cost: overall.totalCost,
	};
}

const once = { requests: 1, input: 3, output: 1, cost: 0.06 };
const twoCalls = { requests: 2, input: 6, output: 2, cost: 0.12 };

/** The request rows the parser derives from `file`, with their logical origins. */
async function parsedRows(file: string): Promise<MessageStatsInput[]> {
	return (await parser.parseSessionFile(file)).stats;
}

/**
 * Stores `rows` as an older writer's INSERT did: it names no origin column and its guard keys on the
 * physical entry id, so a marked copy is stored as a call of its own, with a NULL origin.
 */
function storeAsOlderWriter(database: Database, rows: readonly MessageStatsInput[]): void {
	const insert = database.query(
		`INSERT INTO messages (session_file, entry_id, folder, model, provider, api, timestamp, stop_reason,
			input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
			cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
	);
	for (const row of rows) {
		const cost = row.usage.cost;
		insert.run(
			row.sessionFile,
			row.entryId,
			row.folder,
			row.model,
			row.provider,
			row.api,
			row.timestamp,
			row.stopReason,
			row.usage.input,
			row.usage.output,
			row.usage.cacheRead,
			row.usage.cacheWrite,
			row.usage.totalTokens,
			cost?.input ?? 0,
			cost?.output ?? 0,
			cost?.cacheRead ?? 0,
			cost?.cacheWrite ?? 0,
			cost?.total ?? 0,
		);
	}
}

/** Each stored request row as [database id, physical entry id, transcript]. */
function storedRequests(): [number | undefined, string, string][] {
	return getRecentRequests(10).map(row => [row.id, row.entryId, row.sessionFile]);
}

/** Each stored call as [physical entry id, transcript], sorted. */
function storedCalls(): [string, string][] {
	return storedRequests()
		.map(([, entryId, sessionFile]): [string, string] => [entryId, sessionFile])
		.sort();
}

/**
 * Writes and syncs a transcript holding an original and its marked copy, a parent's original, and a fork
 * holding a marked copy of it: two calls, each stored once, under its original's row.
 */
async function syncedCopies(folder: string): Promise<{ files: string[]; calls: [string, string][] }> {
	const directory = `${getSessionsDir()}/${folder}`;
	const sameFile = `${directory}/01_same.jsonl`;
	const parentFile = `${directory}/02_parent.jsonl`;
	const forkFile = `${directory}/03_fork.jsonl`;
	await writeSession(sameFile, [
		{ ...original, id: "same-original" },
		{ ...firstCopy, copyOf: "same-original" },
	]);
	await writeSession(parentFile, [original]);
	await writeSession(forkFile, [secondCopy], parentFile);
	const files = [sameFile, parentFile, forkFile];
	await syncAllSessions({ workers: 1, files });
	expect(totals()).toEqual(twoCalls);
	const calls: [string, string][] = [
		["same-original", sameFile],
		[original.id, parentFile],
	];
	return { files, calls: calls.sort() };
}

/**
 * Leaves the rows of `files` as an older writer's sync stores them after the migration: every row, marked
 * copies included, without an origin. The cursors stay at the files' ends.
 */
async function storeAsOlderSync(files: readonly string[]): Promise<void> {
	const database = await initDb();
	const rows = (await Promise.all(files.map(file => parsedRows(file)))).flat();
	database.run("DELETE FROM messages");
	storeAsOlderWriter(database, rows);
}

describe("copied model calls in the stats database", () => {
	for (const sourceFirst of [true, false]) {
		it(`counts a default paid BTW answer once after JSON round-trip promotion (${sourceFirst ? "source" : "promoted"} journal first)`, async () => {
			const side = createMockModel({ responses: [{ content: ["Paid side answer."], usage: original.usage }] });
			const { session } = createTestSession({
				sessionManager: "persisted",
				config: { sideStreamFn: side.stream },
			});
			try {
				const manager = session.sessionManager;
				const leafId = manager.appendMessage({ role: "user", content: "Seed.", timestamp: Date.now() });
				session.agent.replaceMessages(manager.buildSessionContext().messages);
				await manager.ensureOnDisk();
				const sourceFile = manager.getSessionFile();
				if (!sourceFile) throw new Error("Expected the source journal");
				const sourceId = manager.getSessionId();
				const reply = await runBtwTurn(session, {
					question: "Side question.",
					conversationKey: "btw:stats-json",
					onTextDelta: () => {},
					signal: new AbortController().signal,
				});
				const billed = manager.getEntries().at(-1);
				if (billed?.type !== "model_usage") throw new Error("Expected the side call's billing row");
				const roundTripped: BtwAssistantMessage = JSON.parse(JSON.stringify(reply.assistantMessage));
				expect(roundTripped.btwUsageOrigin?.entryId).toBe(billed.id);
				expect(manager.getLeafId()).toBe(leafId);
				expect(manager.getUsageStatistics()).toMatchObject({ totalTokens: 4100, cost: 0.06 });

				const result = await session.branchFromBtw("Side question.", roundTripped, leafId, sourceId);

				expect(result.cancelled).toBe(false);
				expect(manager.getUsageStatistics()).toMatchObject({ totalTokens: 4100, cost: 0.06 });
				await manager.flush();
				const promotedFile = manager.getSessionFile();
				if (!promotedFile || promotedFile === sourceFile) throw new Error("Expected the promoted journal");
				const files = sourceFirst ? [sourceFile, promotedFile] : [promotedFile, sourceFile];
				await syncAllSessions({ workers: 1, files });
				expect(totals()).toEqual(once);
				const database = await initDb();
				expect(database.query("SELECT origin FROM messages").all()).toEqual([{ origin: billed.id }]);
				// Re-syncing either representation never adds the same paid call again.
				await syncAllSessions({ workers: 1, files });
				expect(totals()).toEqual(once);
			} finally {
				await disposeTestSessions();
			}
		});
	}

	it("counts an original and its copies once through a full sync and later incremental syncs", async () => {
		const file = `${getSessionsDir()}/--tmp--copied-usage/session.jsonl`;
		await writeSession(file, [original, firstCopy]);
		await syncAllSessions({ workers: 1 });
		expect(totals()).toEqual(once);
		const request = getRecentRequests(10)[0];
		expect({ entry: request.entryId, session: request.sessionFile }).toEqual({ entry: original.id, session: file });

		await writeSession(file, [original, firstCopy, secondCopy]);
		await syncAllSessions({ workers: 1 });
		expect(totals()).toEqual(once);
		expect(getRecentRequests(10).map(row => [row.id, row.entryId])).toEqual([[request.id, original.id]]);
		expect((await parser.getSessionEntry(file, secondCopy.id))?.id).toBe(secondCopy.id);
	});

	it("counts repeated orphan copies once without needing the parent's journal", async () => {
		const file = `${getSessionsDir()}/--tmp--orphan-usage/fork.jsonl`;
		await writeSession(file, [firstCopy, secondCopy], "missing-parent.jsonl");
		await syncAllSessions({ workers: 1 });
		expect(totals()).toEqual(once);
		expect(getRecentRequests(10).map(row => [row.entryId, row.sessionFile])).toEqual([[firstCopy.id, file]]);
		const database = await initDb();
		expect(database.query("SELECT entry_id, origin FROM messages").all()).toEqual([
			{ entry_id: firstCopy.id, origin: original.id },
		]);
	});

	for (const firstParsed of ["parent", "fork"] as const) {
		it(`counts an orphan-copy fork beside its parent once, attributed to the parent when ${firstParsed} parses first`, async () => {
			const directory = `${getSessionsDir()}/--tmp--copied-fork`;
			const parentFile = `${directory}/01_parent.jsonl`;
			const forkFile = `${directory}/02_fork.jsonl`;
			await writeSession(parentFile, [original]);
			await writeSession(forkFile, [firstCopy, secondCopy], parentFile);
			const parse = parser.parseSessionFile;
			const firstFile = firstParsed === "parent" ? parentFile : forkFile;
			const firstRead = parse(firstFile);
			const observer = spyOn(parser, "parseSessionFile").mockImplementation(async (file, offset, state, replay) => {
				if (file === firstFile) return firstRead;
				await firstRead;
				return parse(file, offset, state, replay);
			});
			try {
				// As in the full sync's creation order, commit the parent's rows first, regardless of read completion.
				await syncAllSessions({ workers: 1, files: [parentFile, forkFile] });
			} finally {
				observer.mockRestore();
			}
			expect(totals()).toEqual(once);
			expect(getRecentRequests(10).map(row => [row.entryId, row.sessionFile])).toEqual([[original.id, parentFile]]);
		});
	}

	it("guard: retains first-ingest ownership when an orphan-copy fork is committed before its parent", async () => {
		const directory = `${getSessionsDir()}/--tmp--fork-first`;
		const parentFile = `${directory}/parent.jsonl`;
		const forkFile = `${directory}/fork.jsonl`;
		await writeSession(parentFile, [original]);
		await writeSession(forkFile, [firstCopy, secondCopy], parentFile);
		await syncAllSessions({ workers: 1, files: [forkFile, parentFile] });
		expect(totals()).toEqual(once);
		expect(getRecentRequests(10).map(row => [row.entryId, row.sessionFile])).toEqual([[firstCopy.id, forkFile]]);
	});

	it("guard: fills origin on an old-schema database without changing its totals or physical ids", async () => {
		const file = `${getSessionsDir()}/--tmp--legacy-origin/session.jsonl`;
		await writeSession(file, [original]);
		await syncAllSessions({ workers: 1 });
		const before = getRecentRequests(10);
		const beforeTotals = totals();
		closeDb();
		// The nullable origin column and its partial index are the only structural additions here.
		const legacy = new Database(getStatsDbPath());
		try {
			legacy.run("DROP INDEX IF EXISTS idx_messages_origin_missing");
			legacy.run("ALTER TABLE messages DROP COLUMN origin");
		} finally {
			legacy.close();
		}
		const migrated = await initDb();
		expect(migrated.query("SELECT entry_id, origin FROM messages").all()).toEqual([
			{ entry_id: original.id, origin: original.id },
		]);
		expect(getRecentRequests(10)).toEqual(before);
		expect(totals()).toEqual(beforeTotals);
		closeDb();
		await initDb();
		expect(getRecentRequests(10)).toEqual(before);
		expect(totals()).toEqual(beforeTotals);
	});
});

describe("copied model calls an older writer stored", () => {
	it("drops a same-file copy's stored row when a newer ingest learns its origin, keeping the original's row", async () => {
		const file = `${getSessionsDir()}/--tmp--legacy-same-file/session.jsonl`;
		await writeSession(file, [original, firstCopy]);
		const rows = await parsedRows(file);
		const database = await initDb();
		storeAsOlderWriter(database, rows);
		expect(totals()).toEqual({ requests: 2, input: 6, output: 2, cost: 0.12 });
		const kept = storedRequests().filter(([, entryId]) => entryId === original.id);

		insertMessageStats(rows);
		expect(totals()).toEqual(once);
		expect(storedRequests()).toEqual(kept);
	});

	it("drops a fork copy's stored row when the fork is ingested again, keeping its parent's earlier row", async () => {
		const directory = `${getSessionsDir()}/--tmp--legacy-fork`;
		const parentFile = `${directory}/01_parent.jsonl`;
		const forkFile = `${directory}/02_fork.jsonl`;
		await writeSession(parentFile, [original]);
		await writeSession(forkFile, [firstCopy, secondCopy], parentFile);
		const database = await initDb();
		storeAsOlderWriter(database, await parsedRows(parentFile));
		const forkRows = await parsedRows(forkFile);
		storeAsOlderWriter(database, forkRows);
		expect(totals().requests).toBe(3);
		const kept = storedRequests().filter(([, , sessionFile]) => sessionFile === parentFile);

		insertMessageStats(forkRows);
		expect(totals()).toEqual(once);
		expect(storedRequests()).toEqual(kept);
	});

	for (const again of ["parent", "fork"] as const) {
		it(`keeps a fork copy stored first and drops the original an older writer stored later when the ${again} is ingested again`, async () => {
			const directory = `${getSessionsDir()}/--tmp--legacy-later-original`;
			const parentFile = `${directory}/01_parent.jsonl`;
			const forkFile = `${directory}/02_fork.jsonl`;
			await writeSession(parentFile, [original]);
			await writeSession(forkFile, [firstCopy, secondCopy], parentFile);
			const database = await initDb();
			const forkRows = await parsedRows(forkFile);
			insertMessageStats(forkRows);
			const kept = storedRequests();
			expect(kept.map(([, entryId, sessionFile]) => [entryId, sessionFile])).toEqual([[firstCopy.id, forkFile]]);
			const parentRows = await parsedRows(parentFile);
			storeAsOlderWriter(database, parentRows);
			expect(totals().requests).toBe(2);

			insertMessageStats(again === "parent" ? parentRows : forkRows);
			expect(totals()).toEqual(once);
			expect(storedRequests()).toEqual(kept);
		});
	}

	it("keeps the fork copy an older writer stored before its parent's original when the fork is ingested again", async () => {
		const directory = `${getSessionsDir()}/--tmp--legacy-fork-first`;
		const parentFile = `${directory}/01_parent.jsonl`;
		const forkFile = `${directory}/02_fork.jsonl`;
		await writeSession(parentFile, [original]);
		await writeSession(forkFile, [firstCopy, secondCopy], parentFile);
		const database = await initDb();
		const forkRows = await parsedRows(forkFile);
		storeAsOlderWriter(database, forkRows);
		storeAsOlderWriter(database, await parsedRows(parentFile));
		expect(totals().requests).toBe(3);
		const kept = storedRequests().filter(([, entryId]) => entryId === firstCopy.id);

		insertMessageStats(forkRows);
		expect(totals()).toEqual(once);
		expect(storedRequests()).toEqual(kept);
	});

	it("re-derives, at the origin migration, transcripts whose marked copies an older reader stored as calls", async () => {
		const journals = await syncedCopies("--tmp--legacy-migration");
		// The old database counted marked copies separately, with end-of-file cursors and no origin column.
		const database = await initDb();
		const copies = (await Promise.all(journals.files.map(parsedRows)))
			.flat()
			.filter(row => row.origin !== row.entryId);
		storeAsOlderWriter(database, copies);
		closeDb();
		const legacy = new Database(getStatsDbPath());
		try {
			legacy.run("DROP INDEX IF EXISTS idx_messages_origin_missing");
			legacy.run("ALTER TABLE messages DROP COLUMN origin");
		} finally {
			legacy.close();
		}
		await initDb();
		expect(totals().requests).toBe(4);

		await syncAllSessions({ workers: 1, files: journals.files });
		expect({ totals: totals(), calls: storedCalls() }).toEqual({ totals: twoCalls, calls: journals.calls });
	});

	it("repairs, at the next sync, sessions whose marked copies an older writer stored after the migration", async () => {
		const journals = await syncedCopies("--tmp--legacy-after-migration");
		await storeAsOlderSync(journals.files);
		expect(totals().requests).toBe(4);

		await syncAllSessions({ workers: 1, files: journals.files });
		expect({ totals: totals(), calls: storedCalls() }).toEqual({ totals: twoCalls, calls: journals.calls });
	});

	it("guard: a sync with no row missing its origin reads no transcript again and moves no cursor", async () => {
		const journals = await syncedCopies("--tmp--clean-origins");
		const cursors = getFileOffsets(journals.files);
		const reads = spyOn(parser, "parseSessionFile");
		let calls = -1;
		try {
			await syncAllSessions({ workers: 1, files: journals.files });
			calls = reads.mock.calls.length;
		} finally {
			reads.mockRestore();
		}
		expect({ reads: calls, cursors: getFileOffsets(journals.files) }).toEqual({ reads: 0, cursors });
	});

	it("repairs an older writer's rows once: a second sync keeps the totals, reads nothing again and finds no row without an origin", async () => {
		const journals = await syncedCopies("--tmp--legacy-repair-twice");
		await storeAsOlderSync(journals.files);
		await syncAllSessions({ workers: 1, files: journals.files });
		const repaired = { totals: totals(), requests: storedRequests(), cursors: getFileOffsets(journals.files) };
		expect({ totals: repaired.totals, calls: storedCalls() }).toEqual({ totals: twoCalls, calls: journals.calls });

		await syncAllSessions({ workers: 1, files: journals.files });
		const database = await initDb();
		const missing = database
			.query("SELECT COUNT(*) AS rows FROM messages INDEXED BY idx_messages_origin_missing WHERE origin IS NULL")
			.get();
		expect({
			totals: totals(),
			requests: storedRequests(),
			cursors: getFileOffsets(journals.files),
			missing,
		}).toEqual({ ...repaired, missing: { rows: 0 } });
	});

	it("guard: keeps a deleted journal's rows as an older writer stored them, and each later sync reads no journal, moves no cursor and logs no warning", async () => {
		const journals = await syncedCopies("--tmp--legacy-deleted-journal");
		const [deleted, ...readable] = journals.files;
		const database = await initDb();
		const olderRows = await parsedRows(deleted);
		database.query("DELETE FROM messages WHERE session_file = ?").run(deleted);
		storeAsOlderWriter(database, olderRows);
		await fs.rm(deleted);
		const untouchedCursors = getFileOffsets(readable);
		const asStored = {
			session_file: deleted,
			origin: null,
			input_tokens: once.input,
			output_tokens: once.output,
			cost_total: once.cost,
		};
		const state = () => ({
			totals: totals(),
			requests: storedRequests(),
			cursors: getFileOffsets(journals.files),
			unreconciled: database
				.query(
					`SELECT session_file, entry_id, origin, input_tokens, output_tokens, cost_total
					FROM messages INDEXED BY idx_messages_origin_missing WHERE origin IS NULL ORDER BY entry_id`,
				)
				.all(),
		});
		const before = state();
		const warnings: logger.LogEvent[] = [];
		const stopCapture = logger.registerLogSink(event => {
			if (event.level === "warn" || event.level === "error") warnings.push(event);
		});
		const reads = spyOn(parser, "parseSessionFile");
		const sync = async (files?: readonly string[]) => {
			reads.mockClear();
			await syncAllSessions({ workers: 1, files });
			return { reads: reads.mock.calls.map(([file]) => file).sort(), ...state() };
		};
		try {
			// Only the deleted journal needs repair; readable journals remain untouched.
			const { reads: repairReads, ...repaired } = await sync(journals.files);
			expect({
				reads: repairReads,
				totals: repaired.totals,
				requests: repaired.requests,
				calls: storedCalls(),
				unreconciled: repaired.unreconciled,
				otherCursors: getFileOffsets(readable),
			}).toEqual({
				reads: [],
				totals: before.totals,
				requests: before.requests,
				calls: [...journals.calls, [firstCopy.id, deleted]].sort(),
				unreconciled: [
					{ ...asStored, entry_id: firstCopy.id },
					{ ...asStored, entry_id: "same-original" },
				],
				otherCursors: untouchedCursors,
			});
			// Full and targeted syncs continue to find those unrecoverable cached rows.
			const later = [await sync(), await sync(journals.files)];
			expect({ later, warnings }).toEqual({
				later: [
					{ reads: [], ...repaired },
					{ reads: [], ...repaired },
				],
				warnings: [],
			});
		} finally {
			reads.mockRestore();
			stopCapture();
		}
	});
});
