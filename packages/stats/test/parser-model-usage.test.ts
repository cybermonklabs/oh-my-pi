import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getRecentRequests, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getSessionEntry, parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { handleApi } from "@oh-my-pi/omp-stats/server";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-model-usage-");

const USAGE = {
	input: 11,
	output: 2,
	cacheRead: 3,
	cacheWrite: 0,
	totalTokens: 16,
	cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0, total: 6 },
};

/** A `model_usage` entry as the session journals it, one per minute of `minute`. */
function modelUsage(id: string, minute: number, fields: Record<string, unknown>): Record<string, unknown> {
	return {
		type: "model_usage",
		id,
		parentId: null,
		timestamp: new Date(Date.UTC(2026, 10, 10, 10, minute)).toISOString(),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-haiku-4-5",
		stopReason: "stop",
		usage: USAGE,
		...fields,
	};
}

async function writeSession(project: string, entries: Record<string, unknown>[]): Promise<string> {
	const file = path.join(getSessionsDir(), project, "session.jsonl");
	await Bun.write(file, entries.map(entry => `${JSON.stringify(entry)}\n`).join(""));
	return file;
}

describe("model usage session entries", () => {
	it("parses and aggregates non-transcript model calls", async () => {
		const file = await writeSession("--tmp--model-usage", [
			modelUsage("classifier-1", 0, {
				purpose: "auto-thinking",
				role: "smol",
				stopReason: "error",
				errorMessage: "Internal Server Error",
			}),
		]);
		await initDb();
		expect(insertMessageStats((await parseSessionFile(file)).stats)).toBe(1);
		expect(getRecentRequests(1)[0]).toMatchObject({
			entryId: "classifier-1",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-haiku-4-5",
			stopReason: "error",
			errorMessage: "Internal Server Error",
			usage: { totalTokens: 16, cost: { total: 6 } },
		});
	});

	it("opens a model_usage request in the detail endpoint without a payload", async () => {
		const file = await writeSession("--tmp--model-usage-details", [
			modelUsage("judge-1", 0, {
				purpose: "auto-thinking",
				role: "typesafe",
				api: "typesafe",
				provider: "typesafe",
				model: "jev-latest",
			}),
		]);
		await initDb();
		insertMessageStats((await parseSessionFile(file)).stats);
		const [row] = getRecentRequests(1);
		const detail = () => handleApi(new Request(`http://stats.test/api/request/${row.id}`));

		const response = await detail();
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			id: row.id,
			model: "jev-latest",
			output: null,
			messages: [{ type: "model_usage", id: "judge-1", purpose: "auto-thinking" }],
		});

		await Bun.write(file, "");
		expect((await detail()).status).toBe(404);
	});

	it("keeps the purpose and timings of model_usage entries and gives assistant turns no purpose", async () => {
		const file = await writeSession("--tmp--model-usage-purpose", [
			modelUsage("title-1", 0, { purpose: "title", duration: 840, ttft: 210 }),
			// Timings of the wrong type are dropped, not stored.
			modelUsage("caption-1", 1, { purpose: "job-caption", duration: "840", ttft: null }),
			// Without a usable purpose the row must still not pass for a conversation turn.
			modelUsage("anonymous-1", 2, { purpose: 7 }),
			{
				type: "message",
				id: "turn-1",
				parentId: null,
				timestamp: "2026-11-10T10:03:00.000Z",
				message: {
					role: "assistant",
					content: [],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-haiku-4-5",
					usage: USAGE,
					stopReason: "stop",
					timestamp: Date.UTC(2026, 10, 10, 10, 3),
					duration: 1500,
					ttft: 300,
				},
			},
		]);

		const { stats } = await parseSessionFile(file);
		expect(stats.map(row => [row.entryId, row.purpose ?? null, row.duration, row.ttft])).toEqual([
			["title-1", "title", 840, 210],
			["caption-1", "job-caption", null, null],
			["anonymous-1", "unknown", null, null],
			["turn-1", null, 1500, 300],
		]);
	});

	it("fills the purpose and timings of a row stored without them when its session is ingested again", async () => {
		const file = await writeSession("--tmp--model-usage-reingest", [
			modelUsage("title-1", 0, { purpose: "title", duration: 840, ttft: 210 }),
		]);
		const [parsed] = (await parseSessionFile(file)).stats;
		await initDb();
		// What a build that predates the purpose column stored for this entry.
		insertMessageStats([{ ...parsed, purpose: undefined, duration: null, ttft: null }]);
		expect(getRecentRequests(5)).toMatchObject([{ entryId: "title-1", purpose: null, duration: null, ttft: null }]);

		insertMessageStats([parsed]);
		expect(getRecentRequests(5)).toMatchObject([{ entryId: "title-1", purpose: "title", duration: 840, ttft: 210 }]);
	});

	it("re-reads sessions changed since model_usage entries exist to attribute rows stored without a purpose", async () => {
		await writeSession("--tmp--model-usage-recent", [modelUsage("recent-1", 0, { purpose: "title" })]);
		const old = await writeSession("--tmp--model-usage-old", [modelUsage("old-1", 1, { purpose: "title" })]);
		const longAgo = new Date("2026-01-01T00:00:00Z");
		await fs.utimes(old, longAgo, longAgo);
		await syncAllSessions({ workers: 1 });

		// A database ingested before rows kept their purpose.
		const db = await initDb();
		db.run("UPDATE messages SET purpose = NULL");
		db.run("DELETE FROM meta WHERE key = 'model_usage_purpose_v1'");
		closeDb();

		await syncAllSessions({ workers: 1 });
		// Last modified before sessions journaled model_usage: its cursor stays and the file is not read again.
		expect(Object.fromEntries(getRecentRequests(5).map(row => [row.entryId, row.purpose]))).toEqual({
			"recent-1": "title",
			"old-1": null,
		});
	});

	it("returns the journaled reply or judgment answers as the output of a model_usage request", async () => {
		const answers = { relevant: 0.92, kind: ["bugfix", 0.71] };
		const file = await writeSession("--tmp--model-usage-payload", [
			modelUsage("title-1", 0, {
				purpose: "title",
				completion: { prompt: "fix the login", reply: "Fix Login Redirect" },
			}),
			modelUsage("judge-1", 1, {
				purpose: "judge",
				api: "typesafe",
				provider: "typesafe",
				model: "jev-latest",
				judgment: { state: "0f3a", answers },
			}),
		]);
		await initDb();
		insertMessageStats((await parseSessionFile(file)).stats);
		const outputs = new Map<string, unknown>();
		for (const row of getRecentRequests(5)) {
			const response = await handleApi(new Request(`http://stats.test/api/request/${row.id}`));
			outputs.set(row.entryId, ((await response.json()) as { output: unknown }).output);
		}
		expect(Object.fromEntries(outputs)).toEqual({ "title-1": "Fix Login Redirect", "judge-1": answers });
	});

	it("counts original calls once when branch copies retain their usage, on full and incremental reads", async () => {
		const file = path.join(getSessionsDir(), "--tmp--copied-usage", "session.jsonl");
		const timestamp = "2026-08-31T10:00:00.000Z";
		const usage = {
			input: 11,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 20,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
		};
		const refresh = {
			type: "model_usage",
			id: "refresh",
			parentId: null,
			timestamp,
			purpose: "cache-warm",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-haiku-4-5",
			usage,
		};
		const reply = {
			type: "message",
			id: "reply",
			parentId: "refresh",
			timestamp,
			message: {
				role: "assistant",
				api: refresh.api,
				provider: refresh.provider,
				model: refresh.model,
				content: [],
				stopReason: "stop",
				usage,
				timestamp: Date.parse(timestamp),
			},
		};
		const originals = [refresh, reply].map(entry => JSON.stringify(entry)).join("\n") + "\n";
		await Bun.write(file, originals);
		const initial = await parseSessionFile(file);
		await initDb();
		insertMessageStats(initial.stats);
		const copies = [
			{ ...refresh, id: "refresh-copy", parentId: "reply", copyOf: "refresh" },
			{
				type: "message",
				id: "later-user",
				parentId: "refresh-copy",
				timestamp,
				message: { role: "user", content: "Next task." },
			},
			{ ...reply, id: "reply-copy", parentId: "later-user", copyOf: "reply" },
			{ ...refresh, id: "refresh-copy-again", parentId: "reply-copy", copyOf: "refresh" },
		];
		await Bun.write(file, originals + copies.map(entry => JSON.stringify(entry)).join("\n") + "\n");
		const full = await parseSessionFile(file);
		const tail = await parseSessionFile(file, initial.newOffset, initial.parserState);
		insertMessageStats(tail.stats);
		expect(tail.reset).not.toBe(true);
		expect(tail.stats.map(row => row.entryId)).toEqual(["refresh-copy", "reply-copy", "refresh-copy-again"]);
		expect(
			getRecentRequests(10)
				.map(row => row.entryId)
				.sort(),
		).toEqual(["refresh", "reply"]);
		insertMessageStats(full.stats);
		expect(tail.parserState?.replyLink).toEqual({ reply: "reply-copy", user: "later-user" });
		expect((await getSessionEntry(file, "reply-copy"))?.id).toBe("reply-copy");
		const requests = getRecentRequests(10);
		expect(requests).toHaveLength(2);
		expect(requests.reduce((sum, row) => sum + row.usage.totalTokens, 0)).toBe(40);
		expect(requests.reduce((sum, row) => sum + row.usage.cost.total, 0)).toBe(20);
	});

	it("keeps ordinary no-copy tail reads incremental", async () => {
		const file = path.join(getSessionsDir(), "--tmp--ordinary-tail", "session.jsonl");
		const original = {
			type: "model_usage",
			id: "first",
			parentId: null,
			timestamp: "2026-08-31T10:00:00.000Z",
			purpose: "cache-warm",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-haiku-4-5",
			usage: {
				input: 11,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 13,
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
			},
		};
		const prefix = JSON.stringify(original) + "\n";
		await Bun.write(file, prefix);
		const initial = await parseSessionFile(file);
		await Bun.write(file, prefix + JSON.stringify({ ...original, id: "second", parentId: "first" }) + "\n");
		const tail = await parseSessionFile(file, initial.newOffset, initial.parserState);
		expect(tail.reset).not.toBe(true);
		expect(tail.stats.map(row => row.entryId)).toEqual(["second"]);
	});

	it("counts the first orphan copy in a fork and ignores its later copies without changing physical ids", async () => {
		const file = path.join(getSessionsDir(), "--tmp--forked-copies", "session.jsonl");
		const first = {
			type: "model_usage",
			id: "fork-copy",
			copyOf: "original-in-parent",
			parentId: null,
			timestamp: "2026-08-31T10:00:00.000Z",
			purpose: "cache-warm",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-haiku-4-5",
			usage: {
				input: 11,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 13,
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
			},
		};
		await Bun.write(
			file,
			[first, { ...first, id: "second-copy", parentId: "fork-copy" }]
				.map(entry => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		const result = await parseSessionFile(file);
		await initDb();
		insertMessageStats(result.stats);
		expect(getRecentRequests(10).map(row => [row.entryId, row.usage.totalTokens])).toEqual([["fork-copy", 13]]);
		expect((await getSessionEntry(file, "second-copy"))?.id).toBe("second-copy");
	});
});
