import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { getSessionEntry, parseAllSessionEntries, parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { buildSessionTraceFromSnapshots } from "@oh-my-pi/omp-stats/trace";
import { TempDir } from "@oh-my-pi/pi-utils";

const AT = "2026-01-01T00:00:00.000Z";
const TARGET = "disputed";
const RAW = "raw disputed request body";
const PATCHED = "patched disputed request body";
const DISCARDED = "copied disputed final error";
const VISIBLE = "ordinary visible response";
const BEFORE = [
	{ type: "session", version: 3, id: "session", timestamp: AT, cwd: "/work" },
	{
		type: "message",
		id: TARGET,
		parentId: null,
		timestamp: AT,
		message: {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			timestamp: 1,
			stopReason: "error",
			errorMessage: RAW,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
			content: [{ type: "text", text: RAW }],
		},
	},
	{
		type: "message",
		id: "visible",
		parentId: TARGET,
		timestamp: AT,
		message: { role: "user", content: VISIBLE, timestamp: 2 },
	},
	{
		type: "branch_summary",
		id: "discarded",
		parentId: "visible",
		timestamp: AT,
		fromId: TARGET,
		summary: DISCARDED,
		details: { kind: "discarded-entry-branch", discardedEntryId: TARGET, errorMessage: DISCARDED },
	},
];
const AFTER = [
	{
		type: "custom",
		customType: "fork_conflict",
		id: "conflict",
		parentId: "discarded",
		timestamp: AT,
		data: {
			conflictId: "conflict",
			entryId: TARGET,
			journal: { path: "left.jsonl", sessionId: "left" },
			linePosition: 1,
		},
	},
	{
		type: "custom",
		customType: "entry_patch",
		id: "patch",
		parentId: "conflict",
		timestamp: AT,
		data: { patches: [{ entryId: TARGET, message: { content: [{ type: "text", text: PATCHED }] } }] },
	},
];

function jsonl(entries: readonly object[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

describe("stats journal content", () => {
	it("projects a full trace and a single request entry before returning their bodies", async () => {
		using dir = TempDir.createSync("@omp-stats-withheld-");
		const file = dir.join("session.jsonl");
		const text = jsonl([...BEFORE, ...AFTER]);
		await Bun.write(file, text);

		const trace = parseAllSessionEntries(Buffer.from(text));
		const single = await getSessionEntry(file, TARGET);
		const traceJson = JSON.stringify(trace);
		expect(traceJson).toContain(VISIBLE);
		expect(traceJson).not.toContain(RAW);
		expect(traceJson).not.toContain(PATCHED);
		expect(traceJson).not.toContain(DISCARDED);
		expect(single).toMatchObject({ type: "custom_message", id: TARGET, customType: "withheld_entry" });
		expect(single).toEqual(trace.find(entry => "id" in entry && entry.id === TARGET));
		const timeline = buildSessionTraceFromSnapshots({ entries: trace });
		expect(timeline.tracks[0]?.markers).toContainEqual({
			kind: "withheld",
			time: Date.parse(AT),
			label: expect.stringContaining(`Entry ${TARGET} withheld`),
		});
	});

	it("withholds a summary as soon as a later record changes its input", async () => {
		using dir = TempDir.createSync("@omp-stats-withheld-summary-");
		const file = dir.join("session.jsonl");
		const summary = {
			type: "compaction",
			id: "compaction",
			parentId: "visible",
			timestamp: AT,
			firstKeptEntryId: "visible",
			tokensBefore: 10,
			summary: `quoting ${RAW}`,
		};
		const control = [...BEFORE.slice(0, 3), summary];
		await Bun.write(file, jsonl(control));
		expect(await getSessionEntry(file, summary.id)).toEqual(summary);
		const later = { ...AFTER[1], parentId: summary.id };
		const text = jsonl([...control, later]);
		await Bun.write(file, text);
		const selected = parseAllSessionEntries(Buffer.from(text)).find(
			entry => "id" in entry && entry.id === summary.id,
		);
		expect(selected).toMatchObject({ id: summary.id, customType: "invalidated_compaction" });
		expect(JSON.stringify(selected)).not.toContain(RAW);
		expect(await getSessionEntry(file, summary.id)).toEqual(selected);
	});

	it("replays an ingested prefix to remove a disputed error when a deciding record arrives", async () => {
		using dir = TempDir.createSync("@omp-stats-withheld-");
		const file = dir.join("session.jsonl");
		await Bun.write(file, jsonl(BEFORE));
		const before = await parseSessionFile(file);
		expect(before.stats.find(row => row.entryId === TARGET)?.errorMessage).toBe(RAW);
		expect(before.messageErrors).toContainEqual({ sessionFile: file, entryId: TARGET, errorMessage: DISCARDED });
		await fs.appendFile(file, jsonl(AFTER.slice(0, 1)));

		const resumed = await parseSessionFile(file, before.newOffset, before.parserState);
		const full = await parseSessionFile(file);
		expect(resumed.reset).toBe(true);
		expect(resumed.stats).toEqual(full.stats);
		expect(JSON.stringify(full)).not.toContain(RAW);
		expect(JSON.stringify(full)).not.toContain(DISCARDED);
		expect(full.userStats.map(row => row.entryId)).toContain("visible");
	});
});
