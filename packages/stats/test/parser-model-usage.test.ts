import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getRecentRequests, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getSessionEntry, parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { handleApi } from "@oh-my-pi/omp-stats/server";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-model-usage-");

describe("model usage session entries", () => {
	it("parses and aggregates non-transcript model calls", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--model-usage");
		await fs.mkdir(dir, { recursive: true });
		const file = path.join(dir, "session.jsonl");
		await Bun.write(
			file,
			`${JSON.stringify({
				type: "model_usage",
				id: "classifier-1",
				parentId: null,
				timestamp: "2026-08-31T10:00:00.000Z",
				purpose: "auto-thinking",
				role: "smol",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-haiku-4-5",
				stopReason: "error",
				errorMessage: "Internal Server Error",
				usage: {
					input: 11,
					output: 2,
					cacheRead: 3,
					cacheWrite: 0,
					totalTokens: 16,
					cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0, total: 6 },
				},
			})}\n`,
		);

		const result = await parseSessionFile(file);
		await initDb();
		expect(insertMessageStats(result.stats)).toBe(1);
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
		const dir = path.join(getSessionsDir(), "--tmp--model-usage-details");
		await fs.mkdir(dir, { recursive: true });
		const file = path.join(dir, "session.jsonl");
		await Bun.write(
			file,
			`${JSON.stringify({
				type: "model_usage",
				id: "judge-1",
				parentId: null,
				timestamp: "2026-08-31T10:00:00.000Z",
				purpose: "auto-thinking",
				role: "typesafe",
				api: "typesafe",
				provider: "typesafe",
				model: "jev-latest",
				stopReason: "stop",
				usage: {
					input: 927,
					output: 47,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 974,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			})}\n`,
		);
		await initDb();
		insertMessageStats((await parseSessionFile(file)).stats);
		const [row] = getRecentRequests(1);

		const response = await handleApi(new Request(`http://stats.test/api/request/${row.id}`));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			id: row.id,
			model: "jev-latest",
			output: null,
			messages: [{ type: "model_usage", id: "judge-1", purpose: "auto-thinking" }],
		});

		await Bun.write(file, "");
		expect((await handleApi(new Request(`http://stats.test/api/request/${row.id}`))).status).toBe(404);
	});

	it("counts original calls once when branch copies retain their usage, on full and incremental reads", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--copied-usage");
		const file = path.join(dir, "session.jsonl");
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
		// A full re-sync reaches the same consumer totals without rewriting physical entry ids.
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
