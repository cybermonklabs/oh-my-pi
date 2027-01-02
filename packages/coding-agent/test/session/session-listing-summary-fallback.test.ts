import { expect, it } from "bun:test";
import * as path from "node:path";
import {
	getRecentSessions,
	listSessions,
	listSessionsForPicker,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { configs, fixture, header, turn, X } from "./sol8-fixture";

const prompt = "first user prompt";
const shortSummary = "compaction recap";
const compaction =
	JSON.stringify({
		type: "compaction",
		id: "c1",
		parentId: "u1",
		timestamp: "2026-12-06T00:00:02.000Z",
		firstKeptEntryId: "u1",
		summary: "compacted conversation",
		shortSummary,
		tokensBefore: 1,
	}) + "\n";

it("lists a session with a non-object transcript record and its compaction recap", async () => {
	const storage = new MemorySessionStorage();
	const dir = "/sessions";
	const file = path.join(dir, `2026-12-06T00-00-00-000Z_${X}.jsonl`);
	storage.writeTextSync(file, header(X, dir) + turn(prompt) + "null\n" + compaction);

	expect((await listSessions(dir, storage)).map(row => ({ id: row.id, title: row.title }))).toEqual([
		{ id: X, title: shortSummary },
	]);
});

for (const [kind, url] of [...configs, ["memory", "memory"] as const]) {
	for (const [name, slotTitle, expectedTitle] of [
		["never titled", undefined, shortSummary],
		["cleared slot", "", undefined],
		["whitespace slot", " \t ", undefined],
	] as const) {
		it.skipIf(!url)(
			`${kind} ${name}: listings and welcome use a compaction recap only without an adopted title slot`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const { tmp, storage: configuredStorage } = await fixture(scope, kind === "memory" ? "file" : kind, url!);
				const storage = kind === "memory" ? new MemorySessionStorage() : configuredStorage;
				const dir = tmp.join("sessions");
				const file = path.join(dir, `2026-12-06T00-00-00-000Z_${X}.jsonl`);
				const slot =
					slotTitle === undefined ? "" : serializeTitleSlot({ title: slotTitle, source: "user", updatedAt: "t0" });
				await storage.writeText(file, slot + header(X, tmp.path()) + turn(prompt) + compaction);
				await storage.drain();

				const expected = [{ path: file, id: X, title: expectedTitle }];
				const rows = await listSessions(dir, storage);
				expect(rows.map(row => ({ path: row.path, id: row.id, title: row.title }))).toEqual(expected);
				const picker = await listSessionsForPicker(dir, storage, new Set());
				for (const sessions of [picker.sessions, await picker.complete]) {
					expect(sessions.map(row => ({ path: row.path, id: row.id, title: row.title }))).toEqual(expected);
				}
				expect((await getRecentSessions(dir, 4, storage)).map(row => ({ path: row.path, name: row.name }))).toEqual(
					[{ path: file, name: expectedTitle ?? prompt }],
				);
			},
			60_000,
		);
	}
}
