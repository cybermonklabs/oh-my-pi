import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { snapshotEntryDraft } from "@oh-my-pi/pi-coding-agent/session/entry-ownership";
import { closeSessionIndex, recordSessionTitle } from "@oh-my-pi/pi-coding-agent/session/session-index";
import {
	findMostRecentNonEmptySession,
	getRecentSessions,
	listSessions,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionFile, probeSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";

const timestamp = "2024-01-01T00:00:00.000Z";
const STREAMED_BYTES = 8 * 1024 * 1024;

/** An SDK subclass written before the optional BOM argument existed. */
class LegacySlicesStorage extends FileSessionStorage {
	override readTextSlices(file: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		return super.readTextSlices(file, prefixBytes, suffixBytes);
	}
}

interface BoundaryCase {
	name: string;
	marks: number;
	slot?: boolean;
	padding?: number;
	firstLine?: string;
	streamed?: boolean;
	title?: number;
}

const cases: BoundaryCase[] = [
	{ name: "one BOM header", marks: 1 },
	{ name: "two BOM header", marks: 2 },
	{ name: "one BOM physical slot", marks: 1, slot: true },
	{ name: "two BOM physical slot", marks: 2, slot: true },
	{ name: "one BOM header beyond 4 KiB", marks: 1, padding: 5000 },
	{ name: "two BOM header beyond 4 KiB", marks: 2, padding: 5000 },
	{ name: "two BOM slot with header beyond 4 KiB", marks: 2, slot: true, padding: 5000 },
	{ name: "two BOM slot with header beyond 1 MiB", marks: 2, slot: true, padding: 1024 * 1024 + 100 },
	{ name: "streamed two BOM header", marks: 2, streamed: true },
	{ name: "streamed three BOM header", marks: 3, streamed: true },
	{ name: "streamed two BOM physical slot", marks: 2, slot: true, streamed: true },
	{ name: "streamed blank first line", marks: 0, firstLine: "\n", streamed: true },
	{ name: "streamed one BOM before blank first line", marks: 1, firstLine: "\n", streamed: true },
	{ name: "streamed one BOM before whitespace first line", marks: 1, firstLine: " \t\r\n", streamed: true },
	{ name: "streamed two BOM before blank first line", marks: 2, firstLine: "\n", streamed: true },
];

function sessionBody(id: string, cwd: string, boundary: BoundaryCase): string {
	const header = JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp,
		cwd,
		pad: "p".repeat(boundary.padding ?? 0),
		title: boundary.title ?? "header title",
	});
	const turns = [
		{ role: "user", content: "boundary prompt", timestamp: 1 },
		{ role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", timestamp: 2 },
	].map((message, index) =>
		JSON.stringify({ type: "message", id: `m${index}`, parentId: index ? "m0" : null, timestamp, message }),
	);
	const slot = boundary.slot ? serializeTitleSlot({ title: "slot title", source: "user", updatedAt: timestamp }) : "";
	const body = `${"\uFEFF".repeat(boundary.marks)}${boundary.firstLine ?? ""}${slot}${header}\n${turns.join("\n")}\n`;
	return boundary.streamed ? body + " ".repeat(STREAMED_BYTES + 1 - Buffer.byteLength(body)) : body;
}

describe("legacy file slice overrides preserve loaded identity and title", () => {
	let cleanup: AsyncDisposableStack;
	let cwd: string;
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		const tmp = cleanup.adopt(TempDir.createSync("@omp-legacy-slices-"), dir => dir.remove());
		useAgentDir(cleanup, tmp.join("agent"));
		cleanup.defer(closeSessionIndex);
		closeSessionIndex();
		cwd = tmp.join("project");
	});
	afterEach(() => cleanup.disposeAsync());

	for (const boundary of cases) {
		it(`${boundary.name}: directory and indexed welcome rows match the real loader`, async () => {
			const storage = new LegacySlicesStorage();
			const id = Bun.randomUUIDv7();
			const dir = SessionManager.getDefaultSessionDir(cwd);
			const file = path.join(dir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
			await storage.writeText(file, sessionBody(id, cwd, boundary));
			recordSessionTitle(id, "stale indexed title");

			const loaded = await loadSessionFile(file, storage);
			const adopted = loaded.entries[0];
			const valid = adopted?.type === "session";
			const title = valid && adopted.title?.trim() ? adopted.title : undefined;
			expect((await probeSessionFile(file, storage)).header?.id).toBe(valid ? adopted.id : undefined);
			expect((await listSessions(dir, storage)).map(row => ({ id: row.id, title: row.title }))).toEqual(
				valid ? [{ id: adopted.id, title }] : [],
			);
			expect((await getRecentSessions(dir, 4, storage)).map(row => ({ path: row.path, name: row.name }))).toEqual(
				valid ? [{ path: file, name: title?.trim() || "boundary prompt" }] : [],
			);
		});
	}

	for (const kind of ["file", "memory"] as const) {
		it(`${kind}: a non-string adopted title keeps the loaded identity, transcript and welcome prompt`, async () => {
			const storage = kind === "file" ? new LegacySlicesStorage() : new MemorySessionStorage();
			const id = Bun.randomUUIDv7();
			const project = path.dirname(cwd);
			const dir = SessionManager.getDefaultSessionDir(project, undefined, storage);
			const file = path.join(dir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
			await storage.writeText(file, sessionBody(id, project, { name: "non-string title", marks: 0, title: 42 }));
			if (kind === "file") recordSessionTitle(id, "stale indexed title");

			const turns = [
				{ type: "message", message: { role: "user", content: "boundary prompt" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "answer" }] } },
			];
			const loaded = await loadSessionFile(file, storage);
			expect(loaded.entries).toMatchObject([{ type: "session", id }, ...turns]);
			expect((await probeSessionFile(file, storage)).header?.id).toBe(id);
			expect((await listSessions(dir, storage)).map(row => ({ id: row.id, title: row.title }))).toEqual([
				{ id, title: undefined },
			]);
			expect((await getRecentSessions(dir, 4, storage)).map(row => ({ path: row.path, name: row.name }))).toEqual([
				{ path: file, name: "boundary prompt" },
			]);

			const manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
			try {
				expect(manager.getSessionId()).toBe(id);
				expect(snapshotEntryDraft(manager.getEntries())).toMatchObject(turns);
			} finally {
				await manager.close();
			}
		});
	}

	for (const kind of ["native", "legacy"] as const) {
		it(`${kind}: fresh continuation rejects a physical BOM despite a valid display listing, then accepts the unmarked file`, async () => {
			const storage = kind === "native" ? new FileSessionStorage() : new LegacySlicesStorage();
			const id = Bun.randomUUIDv7();
			const dir = SessionManager.getDefaultSessionDir(cwd);
			const file = path.join(dir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
			await storage.writeText(file, sessionBody(id, cwd, { name: "marked", marks: 1 }));
			expect((await loadSessionFile(file, storage)).entries[0]).toMatchObject({ type: "session", id });
			expect((await listSessions(dir, storage)).map(row => row.id)).toEqual([id]);
			expect(await findMostRecentNonEmptySession(dir, storage)).toBeNull();

			await storage.writeText(file, sessionBody(id, cwd, { name: "unmarked", marks: 0 }));
			expect(await findMostRecentNonEmptySession(dir, storage)).toBe(file);
		});
	}
});
