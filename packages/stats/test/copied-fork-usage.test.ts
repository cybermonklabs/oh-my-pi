/**
 * A rewind or a recovery appends copies of kept entries under new ids, each naming its original in `copyOf`.
 * If this regresses, one paid model call counts once per copy in every request, token and cost total.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getRecentRequests, initDb } from "@oh-my-pi/omp-stats/db";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-copied-fork-");

const timestamp = "2026-08-31T10:00:00.000Z";
const call = {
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
const original = {
	type: "model_usage",
	id: "original-usage",
	parentId: null,
	timestamp,
	purpose: "cache-warm",
	...call,
};
const firstCopy = { ...original, id: "recovery-copy", copyOf: original.id };
const secondCopy = { ...firstCopy, id: "second-copy", parentId: firstCopy.id };

async function writeSession(file: string, entries: unknown[], parentSession?: string): Promise<void> {
	const header = { type: "session", version: 3, id: file, cwd: "/example/project", timestamp, parentSession };
	await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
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

/** Each stored request as [physical entry id, transcript]. */
function storedCalls(): [string, string][] {
	return getRecentRequests(10).map(row => [row.entryId, row.sessionFile]);
}

describe("copied model calls in the stats database", () => {
	it("counts an original and its copies once through a full sync and a later incremental sync", async () => {
		const file = `${getSessionsDir()}/--tmp--copied-usage/session.jsonl`;
		await writeSession(file, [original, firstCopy]);
		await syncAllSessions({ workers: 1 });
		expect(totals()).toEqual(once);
		expect(storedCalls()).toEqual([[original.id, file]]);

		await writeSession(file, [original, firstCopy, secondCopy]);
		await syncAllSessions({ workers: 1 });
		expect(totals()).toEqual(once);
		expect(storedCalls()).toEqual([[original.id, file]]);
	});

	it("counts a recovered assistant turn once and still counts the next turn", async () => {
		const file = `${getSessionsDir()}/--tmp--copied-turn/session.jsonl`;
		const message = { role: "assistant", content: [], stopReason: "stop", timestamp: Date.parse(timestamp), ...call };
		const turn = { type: "message", id: "turn", parentId: null, timestamp, message };
		const next = { ...turn, id: "next-turn", parentId: "turn-copy" };
		await writeSession(file, [turn, { ...turn, id: "turn-copy", copyOf: turn.id }, next]);
		await syncAllSessions({ workers: 1 });
		expect(totals()).toEqual({ requests: 2, input: 6, output: 2, cost: 0.12 });
		expect(storedCalls().sort()).toEqual([
			[next.id, file],
			[turn.id, file],
		]);
	});

	it("counts repeated copies in a fork without their original once", async () => {
		const file = `${getSessionsDir()}/--tmp--orphan-usage/fork.jsonl`;
		await writeSession(file, [firstCopy, secondCopy], "missing-parent.jsonl");
		await syncAllSessions({ workers: 1 });
		expect(totals()).toEqual(once);
		expect(storedCalls()).toEqual([[firstCopy.id, file]]);
	});

	for (const first of ["parent", "fork"] as const) {
		it(`counts a fork's copies and the parent's original once when the ${first} is stored first`, async () => {
			const directory = `${getSessionsDir()}/--tmp--copied-fork`;
			const parentFile = `${directory}/parent.jsonl`;
			const forkFile = `${directory}/fork.jsonl`;
			await writeSession(parentFile, [original]);
			await writeSession(forkFile, [firstCopy, secondCopy], parentFile);
			const files = first === "parent" ? [parentFile, forkFile] : [forkFile, parentFile];
			for (const file of files) await syncAllSessions({ workers: 1, files: [file] });
			expect(totals()).toEqual(once);
			expect(storedCalls()).toEqual([first === "parent" ? [original.id, parentFile] : [firstCopy.id, forkFile]]);
		});
	}

	it("counts an entry whose copyOf is no id as a call of its own instead of failing the sync", async () => {
		const file = `${getSessionsDir()}/--tmp--broken-origin/session.jsonl`;
		await writeSession(file, [original, { ...original, id: "broken", copyOf: { id: original.id } }]);
		await syncAllSessions({ workers: 1 });
		expect(
			storedCalls()
				.map(([entryId]) => entryId)
				.sort(),
		).toEqual(["broken", original.id]);
	});

	it("counts a new copy once beside an original stored before the database knew origins", async () => {
		const file = `${getSessionsDir()}/--tmp--legacy-origin/session.jsonl`;
		await writeSession(file, [original]);
		await syncAllSessions({ workers: 1 });
		const before = getRecentRequests(10);
		closeDb();
		const legacy = new Database(getStatsDbPath());
		try {
			legacy.run("ALTER TABLE messages DROP COLUMN origin");
		} finally {
			legacy.close();
		}
		await initDb();
		expect(getRecentRequests(10)).toEqual(before);

		await writeSession(file, [original, firstCopy]);
		await syncAllSessions({ workers: 1 });
		expect(totals()).toEqual(once);
		expect(storedCalls()).toEqual([[original.id, file]]);
	});
});
