import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { FileEntry, FileEntryDraft } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { migrateSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const TIMESTAMP = "2025-01-01T00:00:00.000Z";
/** Text that puts a session past the 8 MiB from which a manager streams its transcript in. */
const PAST_STREAM_THRESHOLD = "a".repeat(8 * 1024 * 1024);

function header(id: string, version?: number): Record<string, unknown> {
	return { type: "session", id, ...(version === undefined ? {} : { version }), timestamp: TIMESTAMP };
}

function user(text: string, id?: string): Record<string, unknown> {
	return {
		type: "message",
		...(id === undefined ? {} : { id }),
		timestamp: TIMESTAMP,
		message: { role: "user", content: text, timestamp: 1 },
	};
}

function compaction(firstKeptEntryIndex: number, id?: string, firstKeptEntryId?: string): Record<string, unknown> {
	return {
		type: "compaction",
		...(id === undefined ? {} : { id }),
		timestamp: TIMESTAMP,
		summary: "earlier turns",
		tokensBefore: 100,
		firstKeptEntryIndex,
		...(firstKeptEntryId === undefined ? {} : { firstKeptEntryId }),
	};
}

async function writeSession(dir: string, lines: readonly Record<string, unknown>[]): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const text = lines.map(line => JSON.stringify(line.type === "session" ? { ...line, cwd: dir } : line)).join("\n");
	await Bun.write(file, `${text}\n`);
	return file;
}

/** The session the whole-file load migrates: every line read, then migrated as one array. */
async function loadWhole(file: string): Promise<FileEntryDraft[]> {
	const entries = await loadEntriesFromFile(file);
	migrateSessionEntries(entries);
	return entries;
}

/** The session a manager streams in, migrating each line as it arrives: its header, then its entries. */
async function loadStreamed(file: string, storage: FileSessionStorage): Promise<FileEntry[]> {
	const manager = await SessionManager.open(file, undefined, storage, {
		suppressBreadcrumb: true,
		coldStore: false,
	});
	return [manager.getHeader()!, ...manager.getEntries()];
}

/**
 * The migrated structure of `entries`, with each id written as the position of
 * the entry holding it, since the migration draws new ids at random.
 */
function shape(entries: readonly (FileEntry | FileEntryDraft)[]): Record<string, unknown>[] {
	const positions = new Map<string, number>();
	for (const [position, entry] of entries.entries()) if (entry.type !== "session") positions.set(entry.id, position);
	const ref = (id: string | null | undefined) =>
		typeof id === "string" ? (positions.get(id) ?? `unknown ${id}`) : id;
	return entries.map(entry => {
		if (entry.type === "session") return { type: entry.type, version: entry.version };
		const shaped: Record<string, unknown> = { type: entry.type, id: ref(entry.id), parentId: ref(entry.parentId) };
		if (entry.type === "compaction") {
			shaped.firstKeptEntryId = Object.hasOwn(entry, "firstKeptEntryId") ? ref(entry.firstKeptEntryId) : "absent";
		}
		return shaped;
	});
}

const message = (position: number, parent: number | null) => ({ type: "message", id: position, parentId: parent });

describe("an old session migrates the same streamed in as loaded whole", () => {
	const cases: {
		name: string;
		lines: Record<string, unknown>[];
		expected: Record<string, unknown>[];
		/** Whether the session is large enough that the manager streams it in; a smaller one it loads whole. */
		streams?: true;
	}[] = [
		{
			name: "a v1 compaction keeping an earlier entry keeps that entry's new id",
			lines: [header("s1"), user("a"), user("b"), compaction(2), user("c")],
			expected: [
				{ type: "session", version: 3 },
				message(1, null),
				message(2, 1),
				{ type: "compaction", id: 3, parentId: 2, firstKeptEntryId: 2 },
				message(4, 3),
			],
		},
		{
			name: "a v1 compaction whose index names itself keeps its own new id",
			lines: [header("s1"), user("a"), compaction(2), user("b")],
			expected: [
				{ type: "session", version: 3 },
				message(1, null),
				{ type: "compaction", id: 2, parentId: 1, firstKeptEntryId: 2 },
				message(3, 2),
			],
		},
		{
			name: "a v1 compaction whose index names a later entry without an id keeps no id",
			lines: [header("s1"), user("a"), compaction(3), user("b")],
			expected: [
				{ type: "session", version: 3 },
				message(1, null),
				{ type: "compaction", id: 2, parentId: 1, firstKeptEntryId: undefined },
				message(3, 2),
			],
		},
		{
			name: "a v1 compaction whose index names a later entry carrying an id keeps the id that entry has in the file",
			lines: [header("s1"), user(PAST_STREAM_THRESHOLD, "x1"), compaction(3, "x2"), user("b", "x3")],
			expected: [
				{ type: "session", version: 3 },
				message(1, null),
				{ type: "compaction", id: 2, parentId: 1, firstKeptEntryId: "unknown x3" },
				message(3, 2),
			],
			streams: true,
		},
		{
			name: "a v1 compaction whose index names no entry keeps its firstKeptEntryId",
			lines: [header("s1"), user("a"), compaction(9, undefined, "kept"), user("b")],
			expected: [
				{ type: "session", version: 3 },
				message(1, null),
				{ type: "compaction", id: 2, parentId: 1, firstKeptEntryId: "unknown kept" },
				message(3, 2),
			],
		},
		{
			name: "a v1 compaction whose index names a later header keeps its firstKeptEntryId",
			lines: [header("s1"), user("a"), compaction(3, undefined, "kept"), header("s2"), user("b")],
			expected: [
				{ type: "session", version: 3 },
				message(1, null),
				{ type: "compaction", id: 2, parentId: 1, firstKeptEntryId: "unknown kept" },
				{ type: "session", version: 3 },
				message(4, 2),
			],
		},
		{
			name: "a second header of a current-version session without ids keeps the version the migration gave it",
			lines: [header("s1", 3), user("a"), header("s2", 3), user("b")],
			expected: [{ type: "session", version: 3 }, message(1, null), { type: "session", version: 2 }, message(3, 1)],
		},
	];

	for (const { name, lines, expected, streams } of cases) {
		it(name, async () => {
			using dir = TempDir.createSync("@omp-streamed-migration-");
			const file = await writeSession(dir.path(), lines);
			const storage = new FileSessionStorage();
			const chunkReads = spyOn(storage, "readChunks");
			const whole = shape(await loadWhole(file));
			const streamed = shape(await loadStreamed(file, storage));
			expect({ streamedIn: chunkReads.mock.calls.some(([read]) => read === file), streamed }).toEqual({
				streamedIn: streams ?? false,
				streamed: whole,
			});
			expect(whole).toEqual(expected);
		});
	}
});
