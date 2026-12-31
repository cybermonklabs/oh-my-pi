/**
 * Another writer renamed a session this manager holds: a later process with a lease appended a `title_change` record
 * and wrote the title slot, or a writer that takes no lease (an older omp, an external tool) wrote the journal by
 * hand. This manager's next write takes the records in: an append that finds them past its frontier, a whole rewrite
 * (a /move, `rewriteEntries`) and the recovery of a write the store refused. It then holds the title the records give
 * by their time, as each writer set it: a user rename replaces an auto title and an older user rename; an auto title
 * never replaces a user's. Its next whole write stores that title in the title slot (or, on SQL storage, the stored
 * title); an append writes no slot, so it never writes over what another writer put at the path since. A title stored
 * masked stays masked; a record that holds no title, an empty one included, counts as none; a rolled-back /move keeps
 * the rename either leg took in. Each case runs on file storage and on SQL storage that claims sessions (SQLite, and
 * PostgreSQL and MySQL where the run provides them), a storage per writer, as each omp process holds its own.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import type { SessionTitleSource } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { closeSessionIndex, lookupSessionTitle } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const HELD_VALUE = "zq9-synthetic-service-4821";
const HELD_MARKER = "[REDACTED:env:SERVICE_API_KEY]";

/** A session store; each writer opens its own storage over it. */
interface Store {
	file: boolean;
	open(): Promise<SessionStorage>;
	/** A storage of a writer that takes no lease (an older omp, an external tool). */
	openUnclaimed(): Promise<SessionStorage>;
	close(): Promise<void>;
}

/** SQL storage that claims sessions over `url` (a SQLite file when unset), a client per storage. */
function sqlStore(dir: TempDir, adapter: SqlSessionStorageAdapter, url: string | undefined): Store {
	const databaseUrl = url ?? `sqlite:${dir.join("sessions.db")}`;
	const table = `omp_title_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
	const clients: SQL[] = [];
	const storages: SqlSessionStorage[] = [];
	return {
		file: false,
		async open() {
			const client = new SQL(databaseUrl);
			clients.push(client);
			const storage = await SqlSessionStorage.create({ client, table, adapter, claims: true });
			storages.push(storage);
			return storage;
		},
		async openUnclaimed() {
			const client = new SQL(databaseUrl);
			clients.push(client);
			const storage = await SqlSessionStorage.create({ client, table, adapter, claims: false });
			storages.push(storage);
			return storage;
		},
		async close() {
			for (const storage of storages) await storage.drain().catch(() => {});
			if (clients[0]) await dropSessionStoreTables(clients[0], table);
			for (const client of clients) await client.end();
		},
	};
}

const backends: ReadonlyArray<{ name: string; store(dir: TempDir): Store }> = [
	{
		name: "file storage",
		store: () => ({
			file: true,
			open: async () => new FileSessionStorage(),
			openUnclaimed: async () => new FileSessionStorage(),
			close: async () => {},
		}),
	},
	{ name: "SQLite storage", store: dir => sqlStore(dir, "sqlite", undefined) },
	...(process.env.OMP_TEST_SQL_POSTGRES_URL
		? [
				{
					name: "PostgreSQL storage",
					store: (dir: TempDir) => sqlStore(dir, "postgres", process.env.OMP_TEST_SQL_POSTGRES_URL),
				},
			]
		: []),
	...(process.env.OMP_TEST_SQL_MYSQL_URL
		? [{ name: "MySQL storage", store: (dir: TempDir) => sqlStore(dir, "mysql", process.env.OMP_TEST_SQL_MYSQL_URL) }]
		: []),
];

let settingsState: SettingsTestState | undefined;
let dir: TempDir;
let store: Store | undefined;

beforeEach(() => {
	settingsState = beginSettingsTest();
	dir = TempDir.createSync("@omp-foreign-rename-");
	setAgentDir(dir.join("agent"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await store?.close();
	store = undefined;
	// A rename records the title in history.db under the test's agent dir.
	closeSessionIndex();
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	dir.removeSync();
});

function open(file: string, storage: SessionStorage): Promise<SessionManager> {
	return SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true, throwIfMissing: true });
}

async function settle(manager: SessionManager, storage: SessionStorage): Promise<void> {
	await manager.flush();
	await storage.drain();
}

/** A session holding one turn, titled `title` by `source`; its journal's key. */
async function createTitled(title: string, source: SessionTitleSource): Promise<string> {
	const storage = await store!.open();
	const cwd = dir.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const creator = SessionManager.create(cwd, path.join(getSessionsDir(), "--project--"), storage);
	await creator.ensureOnDisk();
	creator.appendMessage({ role: "user", content: "MARK_ROOT", timestamp: Date.now() });
	await creator.setSessionName(title, source);
	await settle(creator, storage);
	const file = creator.getSessionFile();
	if (!file) throw new Error("Expected a journal");
	await creator.close();
	await storage.drain();
	return file;
}

/** A writer of `file` with its own storage, as another process holds one. */
async function writer(file: string): Promise<{ manager: SessionManager; storage: SessionStorage }> {
	const storage = await store!.open();
	return { manager: await open(file, storage), storage };
}

/** A rename `holder` makes, written, then the session let go; the journal it wrote. */
async function renameAndLetGo(
	holder: { manager: SessionManager; storage: SessionStorage },
	title: string,
	source: SessionTitleSource,
): Promise<string | undefined> {
	await holder.manager.setSessionName(title, source);
	await settle(holder.manager, holder.storage);
	const journal = holder.manager.getSessionFile();
	await holder.manager.close();
	await holder.storage.drain();
	return journal;
}

/** What a fresh process reads for `file`: the title and the journal's `title_change` records in order. */
async function reopened(file: string): Promise<{ title: string | undefined; records: string[]; text: string }> {
	const storage = await store!.open();
	const manager = await open(file, storage);
	const title = manager.getSessionName();
	const records = manager
		.getEntries()
		.flatMap(entry => (entry.type === "title_change" ? [`${entry.source}:${entry.title}`] : []));
	await manager.close();
	return { title, records, text: await storage.readText(file) };
}

/**
 * A writer that takes no lease (an older omp, an external tool) edits `file`'s lines and writes them whole, through a
 * storage of its own.
 */
async function handEdit(file: string, edit: (lines: string[]) => string[]): Promise<void> {
	const storage = await store!.openUnclaimed();
	const lines = (await storage.readText(file)).trimEnd().split("\n");
	await storage.writeText(file, `${edit(lines).join("\n")}\n`);
	await storage.drain();
}

/** The record `line` holds. */
function recordOf(line: string | undefined): { id: string; parentId: string; timestamp: string } {
	if (!line) throw new Error("Expected a record");
	return JSON.parse(line) as { id: string; parentId: string; timestamp: string };
}

/** A `title_change` record another writer wrote, after `parent`. */
function titleChange(
	id: string,
	parent: string,
	title: unknown,
	source: unknown,
	timestamp = new Date().toISOString(),
) {
	return JSON.stringify({ type: "title_change", id, parentId: parent, timestamp, title, source });
}

/** A `title_change` record a writer that takes no lease appends at once to `file`, a file journal, after its last one. */
function appendTitleRecord(file: string, id: string, title: string, source = "user", timestamp?: string): void {
	const last = recordOf(fs.readFileSync(file, "utf8").trimEnd().split("\n").at(-1));
	fs.appendFileSync(file, `${titleChange(id, last.id, title, source, timestamp)}\n`);
}

/** `file`'s title slot written at once in place, as another omp process's rename writes it. */
function writeSlotInPlace(file: string, update: SessionTitleUpdate): void {
	const fd = fs.openSync(file, "r+");
	try {
		fs.writeSync(fd, serializeTitleSlot(update), 0, "utf8");
	} finally {
		fs.closeSync(fd);
	}
}

/** What a file journal's `text` holds: its title slot's title, its header's session id and its title records' titles. */
function journalOf(text: string): { slot: unknown; id: unknown; titles: unknown[] } {
	const [slot, header, ...records] = text
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line) as Record<string, unknown>);
	return {
		slot: slot?.title,
		id: header?.id,
		titles: records.filter(record => record.type === "title_change").map(record => record.title),
	};
}

for (const backend of backends) {
	describe(`another writer's rename on ${backend.name}`, () => {
		it.each([{ rewrite: "a /move" }, { rewrite: "rewriteEntries" }])(
			"survives $rewrite of this session",
			async ({ rewrite }) => {
				store = backend.store(dir);
				const file = await createTitled("OLD", "user");
				const ours = await writer(file);
				const theirsJournal = await renameAndLetGo(await writer(file), "NEW", "user");

				let journal = file;
				if (rewrite === "a /move") {
					const movedCwd = dir.join("moved-cwd");
					fs.mkdirSync(movedCwd, { recursive: true });
					await ours.manager.moveTo(movedCwd);
					journal = ours.manager.getSessionFile()!;
				} else {
					await ours.manager.rewriteEntries();
				}
				await settle(ours.manager, ours.storage);
				const live = ours.manager.getSessionName();
				const oursJournal = ours.manager.getSessionFile();
				await ours.manager.close();

				const after = await reopened(journal);
				expect({
					sameJournal: theirsJournal === file && (rewrite === "a /move" || oursJournal === file),
					live,
					title: after.title,
					records: after.records,
				}).toEqual({ sameJournal: true, live: "NEW", title: "NEW", records: ["user:OLD", "user:NEW"] });
			},
		);

		it("holds a rename that an ordinary append takes in and stores it at the next whole write", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			// Another omp process renames the session: its record, and its title slot (the stored title on SQL storage).
			const theirsJournal = await renameAndLetGo(await writer(file), "NEW", "user");

			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			await settle(ours.manager, ours.storage);
			const afterAppend = {
				live: ours.manager.getSessionName(),
				header: ours.manager.captureState().header.title,
				appended: (await ours.storage.readText(file)).includes("MARK_NEXT"),
			};
			// The next whole write: the base writes the title it held, OLD, over the slot the other writer set.
			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const oursJournal = ours.manager.getSessionFile();
			await ours.manager.close();

			const after = await reopened(file);
			expect({
				sameJournal: theirsJournal === file && oursJournal === file,
				afterAppend,
				title: after.title,
				records: after.records,
			}).toEqual({
				sameJournal: true,
				afterAppend: { live: "NEW", header: "NEW", appended: true },
				title: "NEW",
				records: ["user:OLD", "user:NEW"],
			});
		});

		it("keeps this session's user title over an auto title another writer set after it", async () => {
			store = backend.store(dir);
			const file = await createTitled("A0", "auto");
			const ours = await writer(file);
			await ours.manager.setSessionName("MINE", "user");
			await settle(ours.manager, ours.storage);
			// A writer with a view from before MINE, which takes no lease, sets an auto title: the slot in place, as a
			// rename writes it, then the record after the journal's end, so this session's next write is an append.
			const other = await store.openUnclaimed();
			const slot = { title: "T-AUTO", source: "auto" as const, updatedAt: new Date().toISOString() };
			await other.updateSessionTitle(file, slot);
			const last = recordOf((await other.readText(file)).trimEnd().split("\n").at(-1));
			const record = titleChange("c0ffee13", last.id, "T-AUTO", "auto");
			if (store.file) fs.appendFileSync(file, `${record}\n`);
			else await handEdit(file, lines => [...lines, record]);
			const slotBefore = (await reopened(file)).title;

			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			await ours.manager.close();

			const after = await reopened(file);
			expect({ slotBefore, live, title: after.title, records: after.records }).toEqual({
				// The control: the other writer's slot holds its auto title before this session writes.
				slotBefore: "T-AUTO",
				live: "MINE",
				title: "MINE",
				records: ["auto:A0", "user:MINE", "auto:T-AUTO"],
			});
		});

		it("gives a user rename over the auto title the writer that takes it in held", async () => {
			store = backend.store(dir);
			const file = await createTitled("A0", "auto");
			const theirs = await writer(file);
			const oursJournal = await renameAndLetGo(await writer(file), "MINE", "user");

			// Loaded before the rename: its auto title is not refused, and its write takes the rename in.
			await theirs.manager.setSessionName("T-AUTO", "auto");
			await settle(theirs.manager, theirs.storage);
			const live = theirs.manager.getSessionName();
			const theirsJournal = theirs.manager.getSessionFile();
			const sessionId = theirs.manager.getSessionId();
			await theirs.manager.close();

			const after = await reopened(file);
			expect({
				sameJournal: oursJournal === file && theirsJournal === file,
				live,
				title: after.title,
				records: after.records,
				// The recent-sessions title index, which only file storage keeps, holds the title that stands.
				history: store.file ? lookupSessionTitle(sessionId) : "MINE",
			}).toEqual({
				sameJournal: true,
				live: "MINE",
				title: "MINE",
				records: ["auto:A0", "user:MINE", "auto:T-AUTO"],
				history: "MINE",
			});
		});

		it("keeps the last user rename when an auto title another writer set follows it", async () => {
			store = backend.store(dir);
			const file = await createTitled("A0", "auto");
			const ours = await writer(file);
			const second = await writer(file);
			const firstJournal = await renameAndLetGo(await writer(file), "NEW", "user");
			// Loaded before NEW: it sets an auto title, which follows NEW in the journal.
			const secondJournal = await renameAndLetGo(second, "T-AUTO", "auto");

			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			const oursJournal = ours.manager.getSessionFile();
			await ours.manager.close();

			const after = await reopened(file);
			expect({
				sameJournal: firstJournal === file && secondJournal === file && oursJournal === file,
				live,
				title: after.title,
				records: after.records,
			}).toEqual({
				sameJournal: true,
				live: "NEW",
				title: "NEW",
				records: ["auto:A0", "user:NEW", "auto:T-AUTO"],
			});
		});

		it("keeps this session's own later rename over the one it takes in before it", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			const theirsJournal = await renameAndLetGo(await writer(file), "NEW", "user");

			await ours.manager.setSessionName("MINE", "user");
			await settle(ours.manager, ours.storage);
			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			const oursJournal = ours.manager.getSessionFile();
			await ours.manager.close();

			const after = await reopened(file);
			expect({
				sameJournal: theirsJournal === file && oursJournal === file,
				live,
				title: after.title,
				records: after.records,
			}).toEqual({
				sameJournal: true,
				live: "MINE",
				title: "MINE",
				records: ["user:OLD", "user:NEW", "user:MINE"],
			});
		});

		it("keeps a user rename over an older one that a hand edit puts before it", async () => {
			store = backend.store(dir);
			const file = await createTitled("LATEST", "user");
			const ours = await writer(file);
			// A writer that takes no lease inserts a user rename older than LATEST before LATEST's record; this
			// session's recovery can put the record it did not hold after the one it held.
			await handEdit(file, lines => {
				const latest = lines.pop()!;
				const older = new Date(Date.parse(recordOf(latest).timestamp) - 1000).toISOString();
				return [...lines, titleChange("c0ffee15", recordOf(lines.at(-1)).id, "STALE", "user", older), latest];
			});

			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();

			const after = await reopened(file);
			expect({ live, title: after.title, records: after.records.toSorted() }).toEqual({
				live: "LATEST",
				title: "LATEST",
				records: ["user:LATEST", "user:STALE"],
			});
		});

		it("writes a rename stored masked with its marker, neither the value nor a nested marker", async () => {
			store = backend.store(dir);
			fs.mkdirSync(dir.join("agent"), { recursive: true });
			const mask = new storeMask.SessionStoreMasker({
				env: () => ({ SERVICE_API_KEY: HELD_VALUE }),
				agentDir: dir.join("agent"),
			}).snapshot(dir.join("project"));
			spyOn(SessionManager.prototype, "storeMask").mockReturnValue(mask);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			const theirsJournal = await renameAndLetGo(await writer(file), `deploy ${HELD_VALUE}`, "user");

			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const oursJournal = ours.manager.getSessionFile();
			await ours.manager.close();

			const after = await reopened(file);
			expect({
				sameJournal: theirsJournal === file && oursJournal === file,
				title: after.title,
				records: after.records,
				leaked: after.text.includes(HELD_VALUE),
				nested: after.text.includes(`[${HELD_MARKER}`),
			}).toEqual({
				sameJournal: true,
				title: `deploy ${HELD_MARKER}`,
				records: ["user:OLD", `user:deploy ${HELD_MARKER}`],
				leaked: false,
				nested: false,
			});
		});

		it.each([
			{ what: "no string title", title: 42 as unknown, time: undefined },
			{ what: "a time no date reads", title: "LONG", time: "x".repeat(256) },
			// setSessionName refuses these: the title is empty once its spaces and control characters go.
			{ what: "an empty title", title: "", time: undefined },
			{ what: "a title of spaces and control characters", title: " \t\u0007 ", time: undefined },
		])("ignores a title record that holds $what", async ({ title, time }) => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			await handEdit(file, lines => [
				...lines,
				titleChange("c0ffee12", recordOf(lines.at(-1)).id, title, "user", time ?? new Date().toISOString()),
			]);

			let rewrite = "done";
			await ours.manager.rewriteEntries().catch((error: unknown) => {
				rewrite = String(error);
			});
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();

			const after = await reopened(file);
			expect({ rewrite, live, title: after.title }).toEqual({ rewrite: "done", live: "OLD", title: "OLD" });
		});
	});

	describe(`a /move rolled back after a failed setup step (${backend.name})`, () => {
		it.each([
			{ leg: "the move", renamed: "source" as const },
			{ leg: "the move back", renamed: "destination" as const },
		])("keeps another writer's rename that $leg takes in", async ({ renamed }) => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			if (renamed === "source") await renameAndLetGo(await writer(file), "NEW", "user");
			const snapshot = ours.manager.captureState();

			const movedCwd = dir.join("moved-cwd");
			fs.mkdirSync(movedCwd, { recursive: true });
			await ours.manager.moveTo(movedCwd);
			const moved = ours.manager.getSessionFile()!;
			if (renamed === "destination") {
				// This session holds the moved journal: a writer that takes no lease (an older omp) renames it there.
				await handEdit(moved, lines => [
					...lines,
					titleChange("c0ffee04", recordOf(lines.at(-1)).id, "NEW", "user"),
				]);
			}
			const afterMove = ours.manager.getSessionName();
			// The step after the move fails (the cwd change), and its caller rolls the move back, as /move does.
			const setup = Promise.reject(new Error("cwd change failed"));
			await setup.catch(() => ours.manager.rollbackMove(snapshot));
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			const backAtSource = ours.manager.getSessionFile() === file;
			const destinationGone = !(await ours.storage.exists(moved));
			await ours.manager.close();

			const after = await reopened(file);
			expect({
				afterMove,
				backAtSource,
				destinationGone,
				live,
				title: after.title,
				records: after.records,
			}).toEqual({
				afterMove: renamed === "source" ? "NEW" : "OLD",
				backAtSource: true,
				destinationGone: true,
				live: "NEW",
				title: "NEW",
				records: ["user:OLD", "user:NEW"],
			});
		});
	});
}

describe("a rename an append of this session takes in (file storage)", () => {
	const fileBackend = backends[0]!;

	it.each([{ change: "a newer rename" }, { change: "another session's journal" }])(
		"leaves what another writer puts at the path after it: $change",
		async ({ change }) => {
			store = fileBackend.store(dir);
			const file = await createTitled("OLD", "user");
			const otherFile = change === "a newer rename" ? undefined : await createTitled("OTHER", "user");
			const otherJournal = otherFile ? journalOf(fs.readFileSync(otherFile, "utf8")) : undefined;
			const ours = await writer(file);
			const sessionId = ours.manager.getSessionId();
			// A writer that takes no lease appends a rename's record; this session's append takes it in as it writes.
			appendTitleRecord(file, "c0ffee31", "NEW");
			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			const taken = ours.manager.getSessionName();
			const appended = fs.readFileSync(file, "utf8").includes("MARK_NEXT");
			// Before this session writes again, another writer changes the path: another omp process renames the
			// session (its record, then its slot in place), or puts another session's journal there.
			if (otherFile) fs.renameSync(otherFile, file);
			else {
				const updatedAt = new Date(Date.now() + 1).toISOString();
				appendTitleRecord(file, "c0ffee32", "LATEST", "user", updatedAt);
				writeSlotInPlace(file, { title: "LATEST", source: "user", updatedAt });
			}
			await settle(ours.manager, ours.storage);
			await ours.manager.close();

			expect({ taken, appended, journal: journalOf(fs.readFileSync(file, "utf8")) }).toEqual({
				taken: "NEW",
				appended: true,
				journal: otherJournal ?? { slot: "LATEST", id: sessionId, titles: ["OLD", "NEW", "LATEST"] },
			});
		},
	);

	it("leaves a long user title whole in the recent-sessions index when it refuses another writer's auto title", async () => {
		store = fileBackend.store(dir);
		const title = `SESSION ${"X".repeat(290)}`;
		const file = await createTitled(title, "user");
		const ours = await writer(file);
		const sessionId = ours.manager.getSessionId();
		const indexBefore = lookupSessionTitle(sessionId);
		appendTitleRecord(file, "c0ffee33", "AUTO", "auto");

		ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
		await settle(ours.manager, ours.storage);
		const live = ours.manager.getSessionName();
		const tookRecord = ours.manager
			.getEntries()
			.some(entry => entry.type === "title_change" && entry.title === "AUTO");
		const index = lookupSessionTitle(sessionId);
		await ours.manager.close();

		expect({ indexBefore, tookRecord, liveKept: live !== undefined && title.startsWith(live), index }).toEqual({
			// The control: the index holds the whole title, which the title slot (and so the live title) cuts.
			indexBefore: title,
			tookRecord: true,
			liveKept: true,
			index: title,
		});
	});
});
