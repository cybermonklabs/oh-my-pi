/**
 * A withheld entry and a live writer's checked write (design 6, 5.4 release with the containment rule of 5.6): a later
 * change of a withheld tool call whose number still holds the revoked digits (`4821` inside `948215`) keeps the entry
 * withheld, records no release, and sends nothing of it; a change to digits without them (`948315`) releases it.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CustomEntry, FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const SESSION_ID = "01a1f100-0000-7000-8000-0000000004b4";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const NOTE = "n1";
const ROOT = "u1";
const BASE = { pin: 4821 };
const LEFT = { pin: 1112 };
const SIBLING = { pin: 3334 };
const SAFE = { incident: 948315 };
const RESTORED = { incident: 948215 };
const RESULT = "tool-result";
function toolCall(arguments_: Record<string, number>) {
	return { type: "toolCall" as const, id: "call-1", name: "reviewOutput", arguments: arguments_ };
}
const CONTROL = "UNRELATED_TURN_4B_RESOLUTION";
const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

type Backend = (typeof BACKENDS)[number];

function line(entry: object): string {
	return `${JSON.stringify({ timestamp: TIMESTAMP, ...entry })}\n`;
}

function user(id: string, parentId: string | null, content: string): string {
	return line({ type: "message", id, parentId, message: { role: "user", content, timestamp: 1 } });
}

function journal(cwd: string): string {
	return (
		line({ type: "session", version: 3, id: SESSION_ID, cwd }) +
		user(ROOT, null, CONTROL) +
		line({
			type: "message",
			id: NOTE,
			parentId: ROOT,
			message: {
				role: "assistant",
				content: [toolCall(BASE)],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				timestamp: 2,
				stopReason: "toolUse",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		}) +
		line({
			type: "message",
			id: RESULT,
			parentId: NOTE,
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "reviewOutput",
				isError: false,
				content: [{ type: "text", text: "tool finished" }],
				timestamp: 3,
			},
		})
	);
}

function patch(id: string, args: Record<string, number>): string {
	return line({
		type: "custom",
		customType: "entry_patch",
		id,
		parentId: RESULT,
		data: { patches: [{ entryId: NOTE, message: { content: [toolCall(args)] } }] },
	});
}

function parseJournal(text: string, file: string): FileEntry[] {
	const parsed = parseSessionContent(text);
	if (parsed.invalidHeader || parsed.malformedRecords || parsed.entries[0]?.type !== "session") {
		throw new Error(`UNKNOWN: cannot read a complete journal at ${file}`);
	}
	return parsed.entries;
}

function noteLine(entries: readonly FileEntry[]): SessionEntry {
	const entry = entries.find(entry => entry.id === NOTE);
	if (!entry || entry.type === "session") throw new Error("UNKNOWN: the journal did not contain the seeded note");
	return entry;
}

function records(entries: readonly FileEntry[], customType: string): CustomEntry[] {
	return entries.filter((entry): entry is CustomEntry => entry.type === "custom" && entry.customType === customType);
}

function request(manager: SessionManager): string {
	const text = JSON.stringify(convertToLlm(manager.buildSessionContext().messages));
	if (!text.includes(CONTROL)) throw new Error("UNKNOWN: the request did not carry the control turn");
	return text;
}

async function withWriters(backend: Backend, run: (fixture: JournalFixture) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("@omp-fork4b-resolution-");
	await using db = backend.adapter === "file" ? undefined : await openLeaseDb(backend.adapter, backend.url ?? "");
	await using cleanup = new AsyncDisposableStack();
	const left = dir.join(`2026-12-25T00-00-00-000Z_${SESSION_ID}.jsonl`);
	const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const read = async (file: string) => {
		const content = db ? (await db.row(file))?.content : await Bun.file(file).text();
		if (!content) throw new Error(`UNKNOWN: no journal at ${file}`);
		return content;
	};
	const entries = async (file: string) => parseJournal(await read(file), file);
	const write = async (file: string, content: string) => {
		await other.writeText(file, content);
		await other.drain(file);
		expect(await read(file)).toBe(content);
	};
	const append = async (file: string, entry: string) => {
		await other.refresh?.({ paths: [file] });
		const writer = other.openWriter(file);
		try {
			await writer.append(entry);
		} finally {
			await writer.close();
		}
		await other.drain(file);
		expect(await read(file)).toContain(entry.trimEnd());
	};
	const open = async (file: string, store: SessionStorage) => {
		const manager = await SessionManager.open(file, path.dirname(file), store, { suppressBreadcrumb: true });
		cleanup.defer(() => manager.close());
		if (db) await manager.claimOpenedSession();
		else manager.claimForWriting();
		return manager;
	};
	await write(left, journal(dir.path()));
	await storage.refresh?.({ paths: [left] });
	const manager = await open(left, storage);
	await run({
		left,
		storage,
		other,
		manager,
		read,
		entries,
		write,
		append,
		cleanup,
		reopen: async file => open(file, db ? await db.open({ lease: STILL }) : new FileSessionStorage()),
	});
}

interface JournalFixture {
	left: string;
	storage: SessionStorage;
	other: SessionStorage;
	manager: SessionManager;
	cleanup: AsyncDisposableStack;
	read(file: string): Promise<string>;
	entries(file: string): Promise<FileEntry[]>;
	write(file: string, content: string): Promise<void>;
	append(file: string, entry: string): Promise<void>;
	reopen(file: string): Promise<SessionManager>;
}

function changeContent(body: string, from: Record<string, number>, to: Record<string, number>): string {
	const changed = body.replace(`"arguments":${JSON.stringify(from)}`, `"arguments":${JSON.stringify(to)}`);
	if (changed === body) throw new Error(`UNKNOWN: cannot find the note body ${from} to change`);
	return changed;
}

async function forkWithConflict(
	fixture: JournalFixture,
	options: { beforeConflictPublish?: (file: string) => Promise<void> },
): Promise<string> {
	const { manager, storage } = fixture;
	const left = manager.getSessionFile();
	if (!left) throw new Error("UNKNOWN: the manager has no journal to leave");
	const base = manager.getEntry(NOTE);
	if (base?.type !== "message" || base.message.role !== "assistant") {
		throw new Error("UNKNOWN: the manager did not open the seeded note");
	}
	const baseValue = BASE;
	const rightValue = SIBLING;
	const leftValue = LEFT;
	const moves: { from: string; to: string; reason: string }[] = [];
	const stopListening = manager.onPersistenceNotice(notice => moves.push(notice));
	// The subscription first replays earlier departures of this manager.
	moves.length = 0;
	const writeLines = storage.writeLinesAtomic;
	let injectedAt: string | undefined;
	let siblingRead = false;
	const readChunks = storage.readChunks;
	const edit = options.beforeConflictPublish;
	if (edit) {
		if (!writeLines || !readChunks)
			throw new Error("UNKNOWN: the store cannot stream checked journal reads and writes");
		// A checked write after the reconcile must see the rival edit while the debt is still open.
		storage.writeLinesAtomic = async (file, lines, writeOptions) => {
			if (file !== left && !injectedAt && manager.listWithheldEntries?.().some(entry => entry.entryId === NOTE)) {
				const before = await fixture.entries(file);
				expect(noteLine(before)).toMatchObject({ message: { content: [toolCall(rightValue)] } });
				expect(records(before, "fork_conflict")).toEqual([]);
				await edit(file);
				injectedAt = file;
			}
			await writeLines.call(storage, file, lines, writeOptions);
		};
		storage.readChunks = async function* (file: string, ...args: unknown[]) {
			for await (const chunk of Reflect.apply(readChunks, storage, [file, ...args])) {
				if (file === injectedAt && chunk instanceof Uint8Array && chunk.byteLength > 0) siblingRead = true;
				yield chunk;
			}
		};
	}
	try {
		manager.updateEntryBody(NOTE, entry => {
			if (entry.type !== "message" || entry.message.role !== "assistant")
				throw new Error("UNKNOWN: the seeded call cannot be edited");
			entry.message.content = [toolCall(rightValue)];
		});
		// The other writer changes the same entry before S lands its in-place edit. The added turn also changes the size.
		const addedId = "foreign-turn";
		await fixture.write(
			left,
			changeContent(await fixture.read(left), baseValue, leftValue) + user(addedId, RESULT, "Foreign control"),
		);
		expect(noteLine(await fixture.entries(left))).toMatchObject({ message: { content: [toolCall(leftValue)] } });
		await manager.rewriteEntries();
		await manager.flush();
		const sibling = manager.getSessionFile();
		if (!sibling || sibling === left) throw new Error("UNKNOWN: the two writers did not leave a sibling journal");
		expect(moves.filter(move => move.from === left)).toEqual([expect.objectContaining({ reason: "contested" })]);
		let previous = left;
		for (const move of moves) {
			expect(move).toMatchObject({ from: previous, reason: "contested" });
			expect(move.to).not.toBe(previous);
			previous = move.to;
		}
		expect(previous).toBe(sibling);
		const stored = await fixture.entries(sibling);
		expect(stored.some(entry => entry.id === addedId)).toBe(true);
		if (edit) {
			expect(records(stored, "fork_conflict")).toHaveLength(1);
			if (injectedAt !== sibling || !siblingRead) {
				throw new Error("UNKNOWN: the writer did not land and read the second edit before publishing the conflict");
			}
		}
		return sibling;
	} finally {
		stopListening();
		if (writeLines) storage.writeLinesAtomic = writeLines;
		if (readChunks) storage.readChunks = readChunks;
	}
}

for (const [label, next] of [
	["same revoked digits", RESTORED],
	["fresh digits", SAFE],
] as const) {
	it(`keeps numeric withholding through a checked write with ${label}`, async () => {
		await withWriters(BACKENDS[0]!, async fixture => {
			const sibling = await forkWithConflict(fixture, {
				beforeConflictPublish: file => fixture.append(file, patch("later-content", next)),
			});
			const stored = await fixture.entries(sibling);
			expect(noteLine(stored)).toMatchObject({ message: { content: [toolCall(next)] } });
			const sent = request(fixture.manager);
			const result = {
				decisions: records(stored, "fork_conflict_resolved").flatMap(record => [record.data]),
				open: fixture.manager.listWithheldEntries().map(entry => entry.entryId),
				includesSentValue: sent.includes(String(next.incident)),
			};
			expect(result).toEqual(
				label === "fresh digits"
					? {
							decisions: [expect.objectContaining({ choice: "release", entryId: NOTE })],
							open: [],
							includesSentValue: true,
						}
					: {
							decisions: [],
							open: [NOTE],
							includesSentValue: false,
						},
			);
		});
	}, 60_000);
}
