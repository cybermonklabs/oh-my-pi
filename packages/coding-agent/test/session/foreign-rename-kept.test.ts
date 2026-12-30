/**
 * Another writer renamed a session this manager holds: a later process with a lease appended a `title_change` record
 * and wrote the title slot, or a writer that takes no lease (an older omp, an external tool) wrote the journal by
 * hand. This manager's next write takes the records in, on every path: an append that finds them past its frontier,
 * a whole rewrite (a /move, `rewriteEntries`) and the recovery of a write the store refused. It then holds, and
 * stores in the title slot (or, on SQL storage, the stored title), the title the journal's records give in the
 * journal's order: the last user rename, by either writer; an auto title never replaces a user's. A title stored
 * masked stays masked; a record that holds no title counts as none; labels follow the journal's order too; a
 * rolled-back /move keeps the rename either leg took in. A title store writes nothing over a journal another
 * writer changed since the title was decided, and this manager's stores land in the order it decided them; a
 * title owed to a session stays that session's when the manager leaves it. Each case runs on file storage and on
 * SQL storage that claims sessions (SQLite, and PostgreSQL and MySQL where the run provides them), a storage per
 * writer, as each omp process holds its own.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import type { SessionTitleSource } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	closeSessionIndex,
	lookupSessionTitle,
	recordSessionTitle,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	parseTitleSlotFromContent,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const HELD_VALUE = "zq9-synthetic-service-4821";
const HELD_MARKER = "[REDACTED:env:SERVICE_API_KEY]";

/** Where a store keeps its sessions, for a writer in another process to open it. */
type StoreSpec = { kind: "file" } | { kind: "sql"; adapter: SqlSessionStorageAdapter; url: string; table: string };

/** A session store; each writer opens its own storage over it. */
interface Store {
	file: boolean;
	spec: StoreSpec;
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
		spec: { kind: "sql", adapter, url: databaseUrl, table },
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
			spec: { kind: "file" },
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

/** What a fresh process reads for `file`: the title, the journal's `title_change` records in order, a label. */
async function reopened(
	file: string,
	labelTarget?: string,
): Promise<{ title: string | undefined; records: string[]; text: string; label: string | undefined }> {
	const storage = await store!.open();
	const manager = await open(file, storage);
	const title = manager.getSessionName();
	const records = manager
		.getEntries()
		.flatMap(entry => (entry.type === "title_change" ? [`${entry.source}:${entry.title}`] : []));
	const label = labelTarget === undefined ? undefined : manager.getLabel(labelTarget);
	await manager.close();
	return { title, records, text: await storage.readText(file), label };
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

function isTitleLine(line: string, title: string): boolean {
	return line.includes('"type":"title_change"') && line.includes(`"title":"${title}"`);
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

const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const SQL_SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/sql-session-storage.ts");
const TITLE_SLOT_MODULE = path.join(import.meta.dir, "../../src/session/session-title-slot.ts");

/**
 * A writer in another process that takes no lease (an older omp, an external tool). `rename`: it appends a
 * `title_change` record after the journal's last line and writes the title as a rename does, the slot in place on file
 * storage, the stored title on SQL storage. `replace`: it installs at the same path, in one step, another session's
 * journal of exactly the same length (the same lines under another id of the same length, titled `title`), and
 * prints both lengths.
 */
function otherProcessScript(): string {
	return `
import * as fs from "node:fs";
import { SQL } from "bun";
import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
import { SqlSessionStorage } from ${JSON.stringify(SQL_SESSION_STORAGE_MODULE)};
import { serializeTitleSlot } from ${JSON.stringify(TITLE_SLOT_MODULE)};

const [mode, file, id, title, source, specJson] = process.argv.slice(2);
const spec = JSON.parse(specJson);
const recordAfter = text => {
	const last = JSON.parse(text.trimEnd().split("\\n").at(-1));
	const timestamp = new Date().toISOString();
	return { line: JSON.stringify({ type: "title_change", id, parentId: last.id, timestamp, title, source }), timestamp };
};
// Another session's journal of the same length: its header's id replaced by \`id\`, its title slot \`title\`.
const replacementOf = text => {
	const lines = text.split("\\n");
	const headerAt = lines.findIndex(line => line.includes('"type":"session"'));
	const sessionId = JSON.parse(lines[headerAt]).id;
	if (sessionId.length !== id.length) throw new Error("ids of different lengths");
	const updatedAt = new Date().toISOString();
	const slot = serializeTitleSlot({ title, source, updatedAt });
	const body = lines.slice(headerAt).join("\\n").split(sessionId).join(id);
	return { text: headerAt === 1 ? slot + body : body, updatedAt };
};
const bytes = text => Buffer.byteLength(text, "utf8");
if (spec.kind === "file") {
	const text = fs.readFileSync(file, "utf8");
	if (mode === "rename") {
		const { line, timestamp } = recordAfter(text);
		fs.appendFileSync(file, line + "\\n");
		await new FileSessionStorage().updateSessionTitle(file, { title, source, updatedAt: timestamp });
	} else {
		const replaced = replacementOf(text);
		const staged = file + ".replacement";
		fs.writeFileSync(staged, replaced.text);
		fs.renameSync(staged, file);
		console.log(JSON.stringify({ before: bytes(text), after: fs.statSync(file).size }));
	}
} else {
	const client = new SQL(spec.url);
	const storage = await SqlSessionStorage.create({ client, table: spec.table, adapter: spec.adapter, claims: false });
	const text = await storage.readText(file);
	if (mode === "rename") {
		const { line, timestamp } = recordAfter(text);
		await storage.writeText(file, text.trimEnd() + "\\n" + line + "\\n");
		await storage.updateSessionTitle(file, { title, source, updatedAt: timestamp });
	} else {
		const replaced = replacementOf(text);
		await storage.writeText(file, replaced.text);
		await storage.updateSessionTitle(file, { title, source, updatedAt: replaced.updatedAt });
		console.log(JSON.stringify({ before: bytes(text), after: bytes(replaced.text) }));
	}
	await storage.drain();
	await client.end();
}
`;
}

/** Run {@link otherProcessScript} in a process of its own; what it printed. */
async function otherProcess(
	mode: "rename" | "replace",
	file: string,
	id: string,
	title: string,
	source: SessionTitleSource,
): Promise<string> {
	const script = dir.join("other-writer.ts");
	if (!fs.existsSync(script)) await Bun.write(script, otherProcessScript());
	const child = Bun.spawn([process.execPath, script, mode, file, id, title, source, JSON.stringify(store!.spec)], {
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0) throw new Error(`The other writer's process failed (${code}): ${stderr}`);
	return stdout;
}

/** Another process appends `title`'s record under `id` and writes the title ({@link otherProcessScript}'s `rename`). */
async function otherProcessRenames(file: string, id: string, title: string, source: SessionTitleSource): Promise<void> {
	await otherProcess("rename", file, id, title, source);
}

/** The title `file`'s store holds now: its title slot, which SQL storage lays over the text from its stored title. */
async function storedTitle(file: string): Promise<string | undefined> {
	const storage = await store!.openUnclaimed();
	return parseTitleSlotFromContent(await storage.readText(file))?.title;
}

/** What `file`'s store holds now, as a reader reads it. */
async function storedText(file: string): Promise<string> {
	return (await store!.openUnclaimed()).readText(file);
}

/** `text` without the title slot it starts with, if any: the journal's lines. */
function bodyOf(text: string): string {
	return parseTitleSlotFromContent(text) === undefined ? text : text.slice(text.indexOf("\n") + 1);
}

/**
 * The titles of the whole bodies `storage` publishes, each once it landed, by the title slot the body starts with.
 * The streamed form is counted where the storage has it (a manager writes through it, and file storage's routes
 * through the plain form when that is replaced), the plain form elsewhere.
 */
function wholePublications(storage: SessionStorage): Array<string | undefined> {
	const titles: Array<string | undefined> = [];
	const titleOf = (first: string | undefined) =>
		first === undefined ? undefined : parseTitleSlotFromContent(first)?.title;
	const linesAtomic = storage.writeLinesAtomic?.bind(storage);
	if (linesAtomic) {
		spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
			const all = Array.from(lines);
			await linesAtomic(file, all, options);
			titles.push(titleOf(all[0]));
		});
	} else {
		const textAtomic = storage.writeTextAtomic.bind(storage);
		spyOn(storage, "writeTextAtomic").mockImplementation(async (file, content, options) => {
			await textAtomic(file, content, options);
			titles.push(titleOf(content));
		});
	}
	const linesSync = storage.writeLinesSync?.bind(storage);
	if (linesSync) {
		spyOn(storage, "writeLinesSync").mockImplementation((file, lines, options) => {
			const all = Array.from(lines);
			linesSync(file, all, options);
			titles.push(titleOf(all[0]));
		});
	} else {
		const textSync = storage.writeTextSync.bind(storage);
		spyOn(storage, "writeTextSync").mockImplementation((file, content, options) => {
			textSync(file, content, options);
			titles.push(titleOf(content));
		});
	}
	return titles;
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

		it("stores a rename that an ordinary write of this session takes in", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			// The rename's record only: the writer wrote no title slot.
			await handEdit(file, lines => [...lines, titleChange("c0ffee11", recordOf(lines.at(-1)).id, "NEW", "user")]);

			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			const oursJournal = ours.manager.getSessionFile();
			const sessionId = ours.manager.getSessionId();
			await ours.manager.close();

			const after = await reopened(file);
			expect({
				sameJournal: oursJournal === file,
				live,
				title: after.title,
				records: after.records,
				// The recent-sessions title index, which only file storage keeps, follows the title taken in.
				history: store.file ? lookupSessionTitle(sessionId) : "NEW",
			}).toEqual({
				sameJournal: true,
				live: "NEW",
				title: "NEW",
				records: ["user:OLD", "user:NEW"],
				history: "NEW",
			});
		});

		it("stores this session's user title over an auto title another writer wrote to the slot", async () => {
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

	describe(`a journal another writer reordered (${backend.name})`, () => {
		it("keeps this session's rename that the file holds after another writer's earlier one, in that order", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			await ours.manager.setSessionName("MINE", "user");
			await settle(ours.manager, ours.storage);

			// A writer that takes no lease puts its rename before this session's.
			await handEdit(file, lines => {
				const at = lines.findIndex(line => isTitleLine(line, "MINE"));
				const mine = recordOf(lines[at]);
				const earlier = new Date(Date.parse(mine.timestamp) - 1000).toISOString();
				return [
					...lines.slice(0, at),
					titleChange("c0ffee02", mine.parentId, "THEIRS", "user", earlier),
					...lines.slice(at),
				];
			});

			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();

			const after = await reopened(file);
			expect({ live, title: after.title, records: after.records }).toEqual({
				live: "MINE",
				title: "MINE",
				records: ["user:OLD", "user:THEIRS", "user:MINE"],
			});
		});

		it.each([
			{ other: "another writer's rename", record: "title" },
			{ other: "another writer's auto title", record: "auto" },
			{ other: "another writer's record of no title", record: "custom" },
		])("reads this session's renames in the order the file holds them, with $other", async ({ record }) => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			const old = recordOf((await ours.storage.readText(file)).split("\n").find(line => isTitleLine(line, "OLD")));
			// Two sibling renames, A then B, each a child of OLD.
			await ours.manager.setSessionName("A", "user");
			ours.manager.branch(old.id);
			await ours.manager.setSessionName("B", "user");
			await settle(ours.manager, ours.storage);

			// A writer that takes no lease writes B first, then its own record, then A.
			await handEdit(file, lines => {
				const a = lines.find(line => isTitleLine(line, "A"))!;
				const b = lines.find(line => isTitleLine(line, "B"))!;
				const theirs =
					record === "custom"
						? JSON.stringify({
								type: "custom",
								customType: "probe",
								data: {},
								id: "c0ffee05",
								parentId: old.id,
								timestamp: new Date().toISOString(),
							})
						: titleChange("c0ffee05", old.id, "THEIRS", record === "title" ? "user" : "auto");
				return [...lines.filter(line => line !== a && line !== b), b, theirs, a];
			});

			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();

			const after = await reopened(file);
			const theirs = record === "title" ? ["user:THEIRS"] : record === "auto" ? ["auto:THEIRS"] : [];
			expect({ live, title: after.title, records: after.records }).toEqual({
				live: "A",
				title: "A",
				records: ["user:OLD", "user:B", ...theirs, "user:A"],
			});
		});

		it("reads reordered renames longer than the title slot holds after a reopen", async () => {
			store = backend.store(dir);
			const longA = `A-${"a".repeat(300)}`;
			const longB = `B-${"b".repeat(300)}`;
			const file = await createTitled("OLD", "user");
			const first = await writer(file);
			const old = recordOf((await first.storage.readText(file)).split("\n").find(line => isTitleLine(line, "OLD")));
			await first.manager.setSessionName(longA, "user");
			first.manager.branch(old.id);
			await first.manager.setSessionName(longB, "user");
			await settle(first.manager, first.storage);
			await first.manager.close();
			await first.storage.drain();
			// A fresh process holds the title its slot gives: a cut of the rename.
			const ours = await writer(file);
			const loaded = ours.manager.getSessionName() ?? "";
			await handEdit(file, lines => {
				const a = lines.find(line => isTitleLine(line, longA))!;
				const b = lines.find(line => isTitleLine(line, longB))!;
				const probe = JSON.stringify({
					type: "custom",
					customType: "probe",
					data: {},
					id: "c0ffee41",
					parentId: old.id,
					timestamp: new Date().toISOString(),
				});
				return [...lines.filter(line => line !== a && line !== b), b, probe, a];
			});

			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();

			const after = await reopened(file);
			expect({
				// The control, on the store whose title is the slot: the title read back is a cut of B's rename.
				cut: store.file ? loaded !== longB && longB.startsWith(loaded) : true,
				live,
				title: after.title?.startsWith("A-") && longA.startsWith(after.title),
			}).toEqual({ cut: true, live: longA, title: true });
		});

		it("keeps a user title a first adoption gave when a later one takes in only an auto title", async () => {
			store = backend.store(dir);
			const file = await createTitled("A0", "auto");
			const theirs = await writer(file);
			await renameAndLetGo(await writer(file), "MINE", "user");
			// Its auto title follows MINE in the journal; its write takes MINE in, which stands.
			await theirs.manager.setSessionName("T-AUTO", "auto");
			await settle(theirs.manager, theirs.storage);

			// Another writer's auto title lands between MINE and T-AUTO while this session stays open.
			await handEdit(file, lines => {
				const mine = recordOf(lines.find(line => isTitleLine(line, "MINE")));
				const at = lines.findIndex(line => isTitleLine(line, "T-AUTO"));
				const later = new Date(Date.parse(mine.timestamp) + 1).toISOString();
				return [
					...lines.slice(0, at),
					titleChange("c0ffee03", mine.id, "F-AUTO", "auto", later),
					...lines.slice(at),
				];
			});
			await theirs.manager.rewriteEntries();
			await settle(theirs.manager, theirs.storage);
			const live = theirs.manager.getSessionName();
			await theirs.manager.close();

			const after = await reopened(file);
			expect({ live, title: after.title, records: after.records }).toEqual({
				live: "MINE",
				title: "MINE",
				records: ["auto:A0", "user:MINE", "auto:F-AUTO", "auto:T-AUTO"],
			});
		});

		it("holds the label the file's order gives when another writer's earlier label comes in", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			const target = ours.manager.getEntries().find(entry => entry.type === "message")!.id;
			ours.manager.appendLabelChange(target, "later label");
			await settle(ours.manager, ours.storage);

			// A writer that takes no lease puts its label of the same entry before this session's.
			await handEdit(file, lines => {
				const at = lines.findIndex(line => line.includes('"type":"label"') && line.includes("later label"));
				const later = recordOf(lines[at]);
				const earlier = JSON.stringify({
					type: "label",
					id: "c0ffee06",
					parentId: later.parentId,
					timestamp: new Date(Date.parse(later.timestamp) - 1000).toISOString(),
					targetId: target,
					label: "earlier label",
				});
				return [...lines.slice(0, at), earlier, ...lines.slice(at)];
			});

			await ours.manager.rewriteEntries();
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getLabel(target);
			await ours.manager.close();

			const after = await reopened(file, target);
			expect({ live, label: after.label }).toEqual({ live: "later label", label: "later label" });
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

	describe(`the title's store and another writer's later write (${backend.name})`, () => {
		it.each([
			{ trigger: "this session's rename FIRST" },
			// On file storage an append takes another writer's record in as it writes, and its title goes through the
			// slot; on SQL storage a take-in is published whole, which the next case counts.
			...(backend.name === "file storage" ? [{ trigger: "an append that takes FIRST in" }] : []),
		])(
			"stores, once, the rename another process makes while $trigger waits for its checked slot write",
			async ({ trigger }) => {
				store = backend.store(dir);
				const file = await createTitled("OLD", "user");
				const ours = await writer(file);
				const takeIn = trigger !== "this session's rename FIRST";
				// A writer that takes no lease appends FIRST, the record only.
				if (takeIn) {
					await handEdit(file, lines => [
						...lines,
						titleChange("c0ffee51", recordOf(lines.at(-1)).id, "FIRST", "user"),
					]);
				}
				const wholes = wholePublications(ours.storage);
				// Before this session's first slot write goes through (its own writes before it have landed), another
				// process renames the session SECOND: it appends the record and writes the title. What the store then
				// holds is read at once, before any later write of this session could put SECOND back.
				let slotCalls = 0;
				let slotWritesAfter = 0;
				let afterFirstStore: string | undefined;
				const storeTitle = ours.storage.updateSessionTitle.bind(ours.storage);
				spyOn(ours.storage, "updateSessionTitle").mockImplementation(async (...args) => {
					if (slotCalls++ > 0) {
						await storeTitle(...args);
						slotWritesAfter++;
						return;
					}
					await ours.storage.drain();
					await otherProcessRenames(file, "c0ffee52", "SECOND", "user");
					try {
						return await storeTitle(...args);
					} finally {
						afterFirstStore = await storedTitle(file);
					}
				});

				if (takeIn) ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
				else await ours.manager.setSessionName("FIRST", "user");
				await settle(ours.manager, ours.storage);
				const live = ours.manager.getSessionName();
				await ours.manager.close();
				vi.restoreAllMocks();

				const after = await reopened(file);
				expect({
					raced: slotCalls > 0,
					afterFirstStore,
					// The title that stands after the refusal is published once: whole, by the recovery's rewrite.
					wholeSecond: wholes.filter(title => title === "SECOND").length,
					slotWritesAfter,
					live,
					title: after.title,
					records: after.records,
				}).toEqual({
					raced: true,
					afterFirstStore: "SECOND",
					wholeSecond: 1,
					slotWritesAfter: 0,
					live: "SECOND",
					title: "SECOND",
					records: ["user:OLD", "user:FIRST", "user:SECOND"],
				});
			},
		);

		it.each([
			{ write: "rewriteEntries, taking another writer's FIRST in", title: "FIRST" },
			{ write: "a rename whose append publishes the journal whole", title: "NEW" },
		])("publishes the title once when $write", async ({ title }) => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			if (title === "NEW") {
				// A torn record at the journal's end: the session read from it has no frontier, and its next write
				// publishes the journal whole.
				await handEdit(file, lines => [...lines, '{"type":"custom","torn']);
			}
			const ours = await writer(file);
			if (title === "FIRST") {
				await handEdit(file, lines => [
					...lines,
					titleChange("c0ffee53", recordOf(lines.at(-1)).id, "FIRST", "user"),
				]);
			}
			const wholes = wholePublications(ours.storage);
			let slotWrites = 0;
			const storeTitle = ours.storage.updateSessionTitle.bind(ours.storage);
			spyOn(ours.storage, "updateSessionTitle").mockImplementation(async (...args) => {
				await storeTitle(...args);
				slotWrites++;
			});

			if (title === "FIRST") await ours.manager.rewriteEntries();
			else await ours.manager.setSessionName("NEW", "user");
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();
			vi.restoreAllMocks();

			const after = await reopened(file);
			expect({
				whole: wholes.filter(published => published === title).length,
				slotWrites,
				live,
				stored: after.title,
			}).toEqual({ whole: 1, slotWrites: 0, live: title, stored: title });
		});

		it("writes no title into another session installed at the path with the journal's exact length", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			const otherId = crypto.randomUUID();
			// Before this session's rename goes through its checked slot write, another process installs at the same
			// path, in one step, another session's journal of exactly the same length.
			let lengths: { before: number; after: number } | undefined;
			let installed: string | undefined;
			let slotCalls = 0;
			// A take-in starts its title store without waiting for it (#storeTitleInPlace), and an indexed store queues
			// a title update untracked by `drain()`: this case waits for each one itself, so none is in flight when the
			// store closes and the backend's tables go.
			const stores: Array<Promise<"stored" | "refused">> = [];
			const storeTitle = ours.storage.updateSessionTitle.bind(ours.storage);
			spyOn(ours.storage, "updateSessionTitle").mockImplementation(async (...args) => {
				if (slotCalls++ === 0) {
					await ours.storage.drain();
					lengths = JSON.parse(await otherProcess("replace", file, otherId, "OTHER", "user"));
					installed = await storedText(file);
				}
				const store = storeTitle(...args);
				const outcome: Promise<"stored" | "refused"> = store.then(
					() => "stored" as const,
					() => "refused" as const,
				);
				stores.push(outcome);
				return store;
			});

			await ours.manager.setSessionName("FIRST", "user");
			await settle(ours.manager, ours.storage);
			const outcomes = await Promise.all(stores);
			const live = ours.manager.getSessionName();
			const now = ours.manager.getSessionFile();
			await ours.manager.close();
			vi.restoreAllMocks();

			const theirs = await open(file, await store.open());
			const replacement = { id: theirs.getSessionId(), title: theirs.getSessionName() };
			await theirs.close();
			const sibling = now && now !== file ? (await reopened(now)).title : undefined;
			expect({
				// The control: the journal installed has the length this session expects.
				sameLength: lengths !== undefined && lengths.before === lengths.after,
				// The store refused every write of this session's title to the journal another session took.
				refused: outcomes.length > 0 && outcomes.every(outcome => outcome === "refused"),
				untouched: (await storedText(file)) === installed,
				replacement,
				live,
				// This session goes on in a sibling journal, as it does for any file another session replaced.
				sibling,
			}).toEqual({
				sameLength: true,
				refused: true,
				untouched: true,
				replacement: { id: otherId, title: "OTHER" },
				live: "FIRST",
				sibling: "FIRST",
			});
		});

		it.skipIf(backend.name !== "PostgreSQL storage" && backend.name !== "MySQL storage")(
			"writes no title into another session whose install commits while the checked write waits for the row",
			async () => {
				store = backend.store(dir);
				const spec = store.spec;
				if (spec.kind !== "sql") throw new Error("Expected a SQL store");
				const file = await createTitled("OLD", "user");
				const ours = await writer(file);
				const oldId = ours.manager.getSessionId();
				const otherId = crypto.randomUUID();
				const postgres = spec.adapter === "postgres";
				const at = (n: number) => (postgres ? `$${n}` : "?");
				const client = new SQL(spec.url);
				// The install, by a writer of the tables, in a transaction that holds the session row's lock until this
				// session's checked title write waits for it. It leaves the id table's row naming the old session.
				const locked = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let waited = false;
				let idRowStale = false;
				let installedBody: string | undefined;
				let slotCalls = 0;
				const storeTitle = ours.storage.updateSessionTitle.bind(ours.storage);
				spyOn(ours.storage, "updateSessionTitle").mockImplementation(async (...args) => {
					if (slotCalls++ > 0) return storeTitle(...args);
					await ours.storage.drain();
					// What the install leaves: this journal's lines under the other session's id (the slot aside, which SQL
					// storage lays over the text from its stored title).
					installedBody = bodyOf(await storedText(file))
						.split(oldId)
						.join(otherId);
					const install = client.begin(async transaction => {
						await transaction.unsafe(`SELECT byte_len FROM ${spec.table} WHERE path = ${at(1)} FOR UPDATE`, [
							file,
						]);
						locked.resolve();
						await release.promise;
						await transaction.unsafe(
							`UPDATE ${spec.table}_parts SET content = REPLACE(content, ${at(1)}, ${at(2)}) WHERE path = ${at(3)}`,
							[oldId, otherId, file],
						);
						await transaction.unsafe(
							`UPDATE ${spec.table} SET title = ${at(1)}, content = REPLACE(content, ${at(2)}, ${at(3)}) ` +
								`WHERE path = ${at(4)}`,
							["OTHER", oldId, otherId, file],
						);
					});
					await locked.promise;
					const checked = storeTitle(...args);
					// The refusal this case provokes can land before the install's commit returns here: handled now, still
					// returned below to the session's store, which answers it.
					checked.catch(() => undefined);
					// That the checked write waits for the row this transaction holds: on PostgreSQL a lock not granted; on
					// MySQL its locking read of the row in flight on another connection (MySQL 8.4 lists such a wait in no
					// lock table this test can read reliably: the read sits in the optimizer's row read, "statistics").
					const waiting = postgres
						? "SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted"
						: "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() " +
							`AND INFO LIKE 'SELECT byte_len FROM ${spec.table} WHERE path = % FOR UPDATE'`;
					for (let poll = 0; poll < 200 && !waited; poll++) {
						const [row] = (await client.unsafe(waiting)) as Array<{ n: number | string }>;
						waited = Number(row?.n ?? 0) > 0;
						// The server's lock state is the only signal that the checked write waits: poll it.
						if (!waited) await Bun.sleep(25);
					}
					const [idRow] = (await client.unsafe(`SELECT session_id FROM ${spec.table}_ids WHERE path = ${at(1)}`, [
						file,
					])) as Array<{ session_id: string }>;
					idRowStale = idRow?.session_id === oldId.toLowerCase();
					release.resolve();
					await install;
					return checked;
				});

				await ours.manager.setSessionName("FIRST", "user");
				await settle(ours.manager, ours.storage);
				const live = ours.manager.getSessionName();
				const now = ours.manager.getSessionFile();
				await ours.manager.close();
				vi.restoreAllMocks();
				await client.end();

				const theirs = await open(file, await store.open());
				const replacement = { id: theirs.getSessionId(), title: theirs.getSessionName() };
				await theirs.close();
				const sibling = now && now !== file ? (await reopened(now)).title : undefined;
				expect({
					waited,
					idRowStale,
					untouched: bodyOf(await storedText(file)) === installedBody,
					replacement,
					live,
					sibling,
				}).toEqual({
					waited: true,
					idRowStale: true,
					untouched: true,
					replacement: { id: otherId, title: "OTHER" },
					live: "FIRST",
					sibling: "FIRST",
				});
			},
		);

		it("writes a rename in place, with no whole write, while this session's appends are still in flight", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			let wholeWrites = 0;
			const writeText = ours.storage.writeTextAtomic.bind(ours.storage);
			spyOn(ours.storage, "writeTextAtomic").mockImplementation(async (...args) => {
				wholeWrites++;
				return writeText(...args);
			});
			const writeLines = ours.storage.writeLinesAtomic?.bind(ours.storage);
			if (writeLines) {
				spyOn(ours.storage, "writeLinesAtomic").mockImplementation(async (...args) => {
					wholeWrites++;
					return writeLines(...args);
				});
			}

			// On SQL storage the appends are queued, unconfirmed, when the rename's store checks the journal's size.
			for (let turn = 0; turn < 4; turn++) {
				ours.manager.appendMessage({ role: "user", content: `MARK_${turn}`, timestamp: Date.now() });
			}
			const renamed = ours.manager.setSessionName("NEW", "user");
			ours.manager.appendMessage({ role: "user", content: "MARK_AFTER", timestamp: Date.now() });
			await renamed;
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();
			vi.restoreAllMocks();

			const after = await reopened(file);
			expect({ wholeWrites, live, title: after.title }).toEqual({ wholeWrites: 0, live: "NEW", title: "NEW" });
		});

		it("writes no older rename of this session after a newer one when another writer's rename comes in", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			await handEdit(file, lines => [
				...lines,
				titleChange("c0ffee53", recordOf(lines.at(-1)).id, "THEIRS", "user"),
			]);
			const written: Array<string | undefined> = [];
			const storeTitle = ours.storage.updateSessionTitle.bind(ours.storage);
			spyOn(ours.storage, "updateSessionTitle").mockImplementation(async (...args) => {
				written.push(args[1].title);
				return storeTitle(...args);
			});

			// Two renames in flight; the first one's write takes THEIRS in.
			await Promise.all([
				ours.manager.setSessionName("MINE FIRST", "user"),
				ours.manager.setSessionName("MINE LAST", "user"),
			]);
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();
			vi.restoreAllMocks();

			const after = await reopened(file);
			const newest = written.indexOf("MINE LAST");
			expect({
				olderAfterNewest: newest >= 0 && written.slice(newest).some(title => title !== "MINE LAST"),
				live,
				title: after.title,
				records: after.records,
			}).toEqual({
				olderAfterNewest: false,
				live: "MINE LAST",
				title: "MINE LAST",
				records: ["user:OLD", "user:THEIRS", "user:MINE FIRST", "user:MINE LAST"],
			});
		});

		it("takes in a newer user rename whose title has the same cut in the slot as the one it holds", async () => {
			store = backend.store(dir);
			const prefix = `L-${"x".repeat(300)}`;
			const held = `${prefix}-ONE`;
			const newer = `${prefix}-TWO`;
			const file = await createTitled(held, "user");
			const ours = await writer(file);
			const loaded = ours.manager.getSessionName() ?? "";
			const time = new Date(Date.now() + 1000).toISOString();
			await handEdit(file, lines => [
				...lines,
				titleChange("c0ffee54", recordOf(lines.at(-1)).id, newer, "user", time),
			]);

			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			const sessionId = ours.manager.getSessionId();
			await ours.manager.close();

			const after = await reopened(file);
			expect({
				// The control, on the store whose title is the slot: this session held a cut of its rename.
				cut: store.file ? loaded !== held && held.startsWith(loaded) : true,
				live,
				// The slot, which only file storage keeps, holds the newer rename's time.
				slotTime: store.file ? parseTitleSlotFromContent(after.text)?.updatedAt : time,
				// The recent-sessions title index, which only file storage keeps, holds the newer rename.
				history: store.file ? lookupSessionTitle(sessionId) : newer,
			}).toEqual({ cut: true, live: newer, slotTime: time, history: newer });
		});

		it("records this session's user title in the title index over an auto title another writer recorded there", async () => {
			store = backend.store(dir);
			const file = await createTitled("A0", "auto");
			const ours = await writer(file);
			await ours.manager.setSessionName("MINE", "user");
			await settle(ours.manager, ours.storage);
			const sessionId = ours.manager.getSessionId();
			// A writer with a view from before MINE, which takes no lease, sets an auto title as a rename does: the slot,
			// the recent-sessions title index (file storage only), then the record after the journal's end.
			const other = await store.openUnclaimed();
			await other.updateSessionTitle(file, { title: "T-AUTO", source: "auto", updatedAt: new Date().toISOString() });
			if (store.file) recordSessionTitle(sessionId, "T-AUTO");
			const last = recordOf((await other.readText(file)).trimEnd().split("\n").at(-1));
			const record = titleChange("c0ffee55", last.id, "T-AUTO", "auto");
			if (store.file) fs.appendFileSync(file, `${record}\n`);
			else await handEdit(file, lines => [...lines, record]);
			// The control: the index holds the other writer's auto title before this session writes.
			const indexBefore = store.file ? lookupSessionTitle(sessionId) : "T-AUTO";

			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();

			expect({ indexBefore, live, history: store.file ? lookupSessionTitle(sessionId) : "MINE" }).toEqual({
				indexBefore: "T-AUTO",
				live: "MINE",
				history: "MINE",
			});
		});

		it("holds this session's label when its write takes in another writer's earlier label of the same entry", async () => {
			store = backend.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			const target = ours.manager.getEntries().find(entry => entry.type === "message")!.id;
			// A writer that takes no lease labels the entry after the journal's end.
			await handEdit(file, lines => [
				...lines,
				JSON.stringify({
					type: "label",
					id: "c0ffee56",
					parentId: recordOf(lines.at(-1)).id,
					timestamp: new Date().toISOString(),
					targetId: target,
					label: "THEIRS",
				}),
			]);

			// This session labels it too: its write takes THEIRS in, which the journal holds before OURS.
			ours.manager.appendLabelChange(target, "OURS");
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getLabel(target);
			await ours.manager.close();

			const after = await reopened(file, target);
			expect({ live, label: after.label }).toEqual({ live: "OURS", label: "OURS" });
		});

		it.each([
			{ source: "user" as const, held: "OLD", title: "NEW", revised: 1 },
			{ source: "auto" as const, held: "A0", title: "T-AUTO", revised: 0 },
		])(
			"tells the session-name listeners of a $source title it takes in",
			async ({ source, held, title, revised }) => {
				store = backend.store(dir);
				const file = await createTitled(held, source);
				const ours = await writer(file);
				const names: Array<string | undefined> = [];
				ours.manager.onSessionNameChanged(() => names.push(ours.manager.getSessionName()));
				const revision = ours.manager.titleRevision;
				await handEdit(file, lines => [
					...lines,
					titleChange("c0ffee57", recordOf(lines.at(-1)).id, title, source),
				]);

				ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
				await settle(ours.manager, ours.storage);
				const seen = { names: [...names], revised: ours.manager.titleRevision - revision };
				await ours.manager.close();

				// A user title taken in revises the title (an in-flight rename or auto title is then stale); an auto one does not.
				expect(seen).toEqual({ names: [title], revised });
			},
		);
	});
}

describe("another writer's rename an append takes in (file storage)", () => {
	it("keeps the title a branch copy inherited when a record of no title comes in", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		const ours = await writer(file);
		const old = ours.manager.getEntries().find(entry => entry.type === "title_change")!;
		await ours.manager.setSessionName("NEW", "user");
		await settle(ours.manager, ours.storage);
		// The copy of the path up to OLD's record inherits the title NEW, whose record it does not hold.
		const branch = ours.manager.createBranchedSession(old.id)!;
		await settle(ours.manager, ours.storage);
		const inherited = ours.manager.getSessionName();
		await handEdit(branch, lines => [
			...lines,
			JSON.stringify({
				type: "custom",
				customType: "probe",
				data: {},
				id: "c0ffee21",
				parentId: recordOf(lines.at(-1)).id,
				timestamp: new Date().toISOString(),
			}),
		]);

		ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
		await settle(ours.manager, ours.storage);
		const live = ours.manager.getSessionName();
		await ours.manager.close();

		const after = await reopened(branch);
		expect({ inherited, live, title: after.title }).toEqual({ inherited: "NEW", live: "NEW", title: "NEW" });
	});

	it.each([
		{
			what: "an auto title put before the copied rename",
			title: "T-AUTO",
			source: "auto",
			at: "before",
			stands: "NEW",
		},
		{
			what: "a user rename put before the copied rename",
			title: "THEIRS",
			source: "user",
			at: "before",
			stands: "NEW",
		},
		{ what: "a user rename appended after it", title: "THEIRS", source: "user", at: "end", stands: "THEIRS" },
	])(
		"keeps the title a branch copy inherited unless a later record replaces it: $what",
		async ({ title, source, at, stands }) => {
			store = backends[0]!.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			const old = ours.manager.getEntries().find(entry => entry.type === "title_change")!;
			await ours.manager.setSessionName("NEW", "user");
			await settle(ours.manager, ours.storage);
			const branch = ours.manager.createBranchedSession(old.id)!;
			await settle(ours.manager, ours.storage);
			const inherited = ours.manager.getSessionName();
			await handEdit(branch, lines => {
				if (at === "end") return [...lines, titleChange("c0ffee24", recordOf(lines.at(-1)).id, title, source)];
				const index = lines.findIndex(line => isTitleLine(line, "OLD"));
				const copied = recordOf(lines[index]);
				const earlier = new Date(Date.parse(copied.timestamp) - 1000).toISOString();
				return [
					...lines.slice(0, index),
					titleChange("c0ffee24", copied.parentId, title, source, earlier),
					...lines.slice(index),
				];
			});

			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			await settle(ours.manager, ours.storage);
			const live = ours.manager.getSessionName();
			await ours.manager.close();

			const after = await reopened(branch);
			expect({ inherited, live, title: after.title, kept: after.records.includes(`${source}:${title}`) }).toEqual({
				inherited: "NEW",
				live: stands,
				title: stands,
				kept: true,
			});
		},
	);

	it("stores the newer of two renames that appends take in before the first title store runs", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		const ours = await writer(file);
		// A writer that takes no lease appends a rename after the journal's last line, synchronously.
		const appendRename = (id: string, title: string) => {
			const last = recordOf(fs.readFileSync(file, "utf8").trimEnd().split("\n").at(-1));
			fs.appendFileSync(file, `${titleChange(id, last.id, title, "user")}\n`);
		};

		appendRename("c0ffee31", "FIRST");
		// The append takes FIRST in as it writes, and queues the title's store.
		ours.manager.appendMessage({ role: "user", content: "MARK_ONE", timestamp: Date.now() });
		const afterFirst = ours.manager.getSessionName();
		appendRename("c0ffee32", "SECOND");
		ours.manager.appendMessage({ role: "user", content: "MARK_TWO", timestamp: Date.now() });
		const afterSecond = ours.manager.getSessionName();
		await settle(ours.manager, ours.storage);
		// Read before this session closes: the stores the appends queued, and flush(), stored the title.
		const after = await reopened(file);
		await ours.manager.close();

		expect({ afterFirst, afterSecond, title: after.title, records: after.records }).toEqual({
			afterFirst: "FIRST",
			afterSecond: "SECOND",
			title: "SECOND",
			records: ["user:OLD", "user:FIRST", "user:SECOND"],
		});
	});

	it("stores the rename by flush() on a journal with no title slot", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		// A journal an older omp wrote: no title slot line before the header.
		await handEdit(file, lines => (lines[0]!.includes('"type":"session"') ? lines : lines.slice(1)));
		const ours = await writer(file);
		await handEdit(file, lines => [...lines, titleChange("c0ffee22", recordOf(lines.at(-1)).id, "NEW", "user")]);

		ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
		await settle(ours.manager, ours.storage);
		const live = ours.manager.getSessionName();
		// Read before this session closes: flush() alone stored the title.
		const after = await reopened(file);
		await ours.manager.close();

		expect({ live, title: after.title }).toEqual({ live: "NEW", title: "NEW" });
	});

	it("stores the rename when the session is sealed and closed right after the append", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		const ours = await writer(file);
		await handEdit(file, lines => [...lines, titleChange("c0ffee23", recordOf(lines.at(-1)).id, "NEW", "user")]);

		ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
		ours.manager.seal();
		await ours.manager.close();

		const after = await reopened(file);
		expect({ title: after.title, records: after.records }).toEqual({
			title: "NEW",
			records: ["user:OLD", "user:NEW"],
		});
	});

	it.each([
		{ refused: "the slot write", body: false },
		{ refused: "the slot write and the whole write", body: true },
	])(
		"stores the rename a sealed close owes, or reports it unstored, when the store refuses $refused",
		async ({ body }) => {
			store = backends[0]!.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			await handEdit(file, lines => [...lines, titleChange("c0ffee27", recordOf(lines.at(-1)).id, "NEW", "user")]);
			const refusals = { slot: 0, body: 0 };
			spyOn(ours.storage, "updateSessionTitle").mockImplementation(async () => {
				refusals.slot++;
				throw new Error("SYNTHETIC REFUSED SLOT WRITE");
			});
			if (body) {
				spyOn(ours.storage, "writeTextAtomic").mockImplementation(async () => {
					refusals.body++;
					throw new Error("SYNTHETIC REFUSED WHOLE WRITE");
				});
			}

			// The append takes NEW in; the seal keeps the store it queued from running before close.
			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			const live = ours.manager.getSessionName();
			ours.manager.seal();
			let closeFailed = false;
			await ours.manager.close().catch(() => {
				closeFailed = true;
			});
			vi.restoreAllMocks();

			const after = await reopened(file);
			expect({
				live,
				slotRefused: refusals.slot > 0,
				bodyRefused: refusals.body > 0,
				closeFailed,
				title: after.title,
			}).toEqual({
				live: "NEW",
				slotRefused: true,
				bodyRefused: body,
				closeFailed: body,
				title: body ? "OLD" : "NEW",
			});
		},
	);

	it("stores the rename at close after the store refused the rewrite flush() made for it on a slotless journal", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		await handEdit(file, lines => (lines[0]!.includes('"type":"session"') ? lines : lines.slice(1)));
		const ours = await writer(file);
		await handEdit(file, lines => [...lines, titleChange("c0ffee26", recordOf(lines.at(-1)).id, "NEW", "user")]);
		ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
		// The store refuses the next whole write once.
		let refusals = 0;
		const write = ours.storage.writeTextAtomic.bind(ours.storage);
		spyOn(ours.storage, "writeTextAtomic").mockImplementation(async (...args) => {
			if (refusals === 0) {
				refusals++;
				throw new Error("SYNTHETIC REFUSED WRITE");
			}
			return write(...args);
		});

		await ours.manager.flush().catch(() => undefined);
		// The control: the refused write left the journal without the rename's title.
		const storedAfterFlush = (await reopened(file)).title === "NEW";
		ours.manager.seal();
		await ours.manager.close().catch(() => undefined);

		const after = await reopened(file);
		expect({ refusals, storedAfterFlush, title: after.title }).toEqual({
			refusals: 1,
			storedAfterFlush: false,
			title: "NEW",
		});
	});

	it("stores the rename on a slotless journal when the session is sealed and closed after the append", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		const opensWithHeader = async () => (await Bun.file(file).text()).startsWith('{"type":"session"');
		await handEdit(file, lines => (lines[0]!.includes('"type":"session"') ? lines : lines.slice(1)));
		const slotlessBefore = await opensWithHeader();
		const ours = await writer(file);
		await handEdit(file, lines => [...lines, titleChange("c0ffee25", recordOf(lines.at(-1)).id, "NEW", "user")]);

		ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
		ours.manager.seal();
		await ours.manager.close();

		const slotlessAfter = await opensWithHeader();
		const after = await reopened(file);
		expect({ slotlessBefore, slotlessAfter, title: after.title, records: after.records }).toEqual({
			slotlessBefore: true,
			slotlessAfter: false,
			title: "NEW",
			records: ["user:OLD", "user:NEW"],
		});
	});

	it.each([
		{ leave: "setSessionFile", when: "before it", refused: false },
		{ leave: "newSession", when: "before it", refused: false },
		{ leave: "fork", when: "before it", refused: false },
		{ leave: "setSessionFile", when: "while it loads its target", refused: false },
		{ leave: "setSessionFile", when: "before it", refused: true },
	])(
		"stores the title a slotless journal is owed, or drops it, when $leave leaves the session; take-in $when, whole write refused: $refused",
		async ({ leave, when, refused }) => {
			store = backends[0]!.store(dir);
			const slotless = (lines: string[]) => (lines[0]!.includes('"type":"session"') ? lines : lines.slice(1));
			const other = await createTitled("OTHER", "user");
			await handEdit(other, slotless);
			const file = await createTitled("OLD", "user");
			await handEdit(file, slotless);
			const ours = await writer(file);
			// A writer that takes no lease appends NEW; this session's next append takes it in, and a journal with no slot
			// gets the title from a whole write, which nothing has made yet.
			const takeIn = () => {
				const last = recordOf(fs.readFileSync(file, "utf8").trimEnd().split("\n").at(-1));
				fs.appendFileSync(file, `${titleChange("c0ffee58", last.id, "NEW", "user")}\n`);
				ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
				return ours.manager.getSessionName();
			};
			let owed: string | undefined;
			if (when === "before it") owed = takeIn();
			else {
				// The switch reads its target's size first as it loads it: the take-in lands in the session it leaves then.
				const stat = ours.storage.statSync.bind(ours.storage);
				spyOn(ours.storage, "statSync").mockImplementation(statPath => {
					if (owed === undefined && statPath === other) owed = takeIn();
					return stat(statPath);
				});
			}
			let refusals = 0;
			if (refused) {
				spyOn(ours.storage, "writeTextAtomic").mockImplementation(async () => {
					refusals++;
					throw new Error("SYNTHETIC REFUSED WRITE");
				});
			}
			const otherBefore = await Bun.file(other).text();
			// The control for a refused whole write: the journal left as it stands before the switch, and the title a
			// fresh process reads from it.
			const leftBefore = refused ? await Bun.file(file).text() : undefined;
			const storedBefore = refused ? (await reopened(file)).title : undefined;

			// No flush first: a direct switch, as an SDK caller makes it.
			if (leave === "setSessionFile") await ours.manager.setSessionFile(other);
			else if (leave === "newSession") await ours.manager.newSession();
			else await ours.manager.fork();
			vi.restoreAllMocks();
			const opened = ours.manager.getSessionFile();
			await settle(ours.manager, ours.storage);
			await ours.manager.close();

			const otherAfter = await Bun.file(other).text();
			const leftAfter = await Bun.file(file).text();
			const after = await reopened(file);
			expect({
				owed,
				refused: refusals > 0,
				switched: opened !== undefined && opened !== file,
				title: after.title,
				// A refused whole write leaves the journal exactly as it was.
				leftUntouched: leftBefore === undefined || leftAfter === leftBefore,
				// The session switched to gets no write of the title the session left was owed.
				otherUntouched: otherAfter === otherBefore,
			}).toEqual({
				owed: "NEW",
				refused,
				switched: true,
				title: refused ? storedBefore : "NEW",
				leftUntouched: true,
				otherUntouched: true,
			});
		},
	);

	it("stores the title on the next write when the slot write and the whole rewrite behind it are both refused", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		const ours = await writer(file);
		// The slot write is refused, and so is the whole rewrite its refusal falls back to: the title stays owed, and
		// the write after them carries it.
		let slotRefusals = 0;
		const storeTitle = ours.storage.updateSessionTitle.bind(ours.storage);
		spyOn(ours.storage, "updateSessionTitle").mockImplementation(async (...args) => {
			if (slotRefusals++ > 0) return storeTitle(...args);
			throw new SessionWriteConflictError(args[0], 0, 1);
		});
		let wholeRefusals = 0;
		const writeText = ours.storage.writeTextAtomic.bind(ours.storage);
		spyOn(ours.storage, "writeTextAtomic").mockImplementation(async (...args) => {
			if (wholeRefusals++ > 0) return writeText(...args);
			throw new Error("SYNTHETIC REFUSED WHOLE WRITE");
		});

		await ours.manager.setSessionName("NEW", "user").catch(() => undefined);
		const storedAfterRefusals = await storedTitle(file);
		vi.restoreAllMocks();
		ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
		await settle(ours.manager, ours.storage);
		await ours.manager.close();

		const after = await reopened(file);
		expect({
			slotRefused: slotRefusals > 0,
			wholeRefused: wholeRefusals > 0,
			storedAfterRefusals,
			title: after.title,
			records: after.records,
		}).toEqual({
			slotRefused: true,
			wholeRefused: true,
			storedAfterRefusals: "OLD",
			title: "NEW",
			records: ["user:OLD", "user:NEW"],
		});
	});

	it.each([{ other: "appends a rename" }, { other: "replaces the journal" }])(
		"writes no title at a sealed close over a journal another writer $other past the seal, and reports it",
		async ({ other }) => {
			store = backends[0]!.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			await handEdit(file, lines => [...lines, titleChange("c0ffee59", recordOf(lines.at(-1)).id, "NEW", "user")]);
			// The append takes NEW in; the seal keeps the store it queued from running before close.
			ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
			const live = ours.manager.getSessionName();
			ours.manager.seal();
			// A writer that takes no lease writes after the seal, before this session closes, and writes no slot.
			const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
			if (other === "appends a rename") {
				fs.appendFileSync(file, `${titleChange("c0ffee5a", recordOf(lines.at(-1)).id, "SECOND", "user")}\n`);
			} else {
				// A whole write that no longer holds this session's last line, a rename in its place.
				const kept = lines.slice(0, -1);
				fs.writeFileSync(
					file,
					`${[...kept, titleChange("c0ffee5b", recordOf(kept.at(-1)).id, "SECOND", "user")].join("\n")}\n`,
				);
			}
			const written = fs.readFileSync(file, "utf8");
			let closeFailed = false;
			await ours.manager.close().catch(() => {
				closeFailed = true;
			});

			// Past the seal this session takes nothing in, so it cannot tell whether NEW still stands: it writes nothing
			// over the other writer's journal and close says the title is unsaved.
			const text = fs.readFileSync(file, "utf8");
			expect({
				live,
				closeFailed,
				slot: parseTitleSlotFromContent(text)?.title,
				untouched: text === written,
			}).toEqual({
				live: "NEW",
				closeFailed: true,
				slot: "OLD",
				untouched: true,
			});
		},
	);

	it.each([
		{ appends: "refused once", publish: "allowed" },
		{ appends: "refused through a sealed close", publish: "allowed" },
		{ appends: "refused through a sealed close", publish: "refused" },
	])(
		"writes no title ahead of the record of a rename whose append failed: appends $appends, whole write $publish",
		async ({ appends, publish }) => {
			store = backends[0]!.store(dir);
			const file = await createTitled("OLD", "user");
			const ours = await writer(file);
			// A full disk refuses appends, the writes with no position; the title slot's write in place has one.
			let refusing = true;
			const writeSync = fs.writeSync;
			spyOn(fs, "writeSync").mockImplementation(((...args: unknown[]) => {
				if (refusing && args[4] === undefined) {
					throw Object.assign(new Error("ENOSPC: synthetic append failure"), { code: "ENOSPC" });
				}
				return (writeSync as (...args: unknown[]) => number)(...args);
			}) as typeof fs.writeSync);
			let slotWrites = 0;
			const storeTitle = ours.storage.updateSessionTitle.bind(ours.storage);
			spyOn(ours.storage, "updateSessionTitle").mockImplementation(async (...args) => {
				slotWrites++;
				return storeTitle(...args);
			});
			if (publish === "refused") {
				spyOn(ours.storage, "writeTextAtomic").mockImplementation(async () => {
					throw new Error("SYNTHETIC REFUSED WHOLE WRITE");
				});
			}

			await ours.manager.setSessionName("NEW", "user");
			const slotAfterRename = parseTitleSlotFromContent(fs.readFileSync(file, "utf8"))?.title;
			let closeFailed = false;
			if (appends === "refused once") {
				refusing = false;
				// The next append writes the missing record first.
				ours.manager.appendMessage({ role: "user", content: "MARK_NEXT", timestamp: Date.now() });
				await settle(ours.manager, ours.storage);
				await ours.manager.close();
			} else {
				ours.manager.seal();
				await ours.manager.close().catch(() => {
					closeFailed = true;
				});
			}
			vi.restoreAllMocks();

			const after = await reopened(file);
			const stored = publish === "allowed";
			expect({
				slotAfterRename,
				closeFailed,
				slotWritten: slotWrites > 0,
				title: after.title,
				records: after.records,
			}).toEqual({
				slotAfterRename: "OLD",
				closeFailed: !stored,
				// Past the seal, the record and the title go together in one whole write, or neither goes.
				slotWritten: appends === "refused once",
				title: stored ? "NEW" : "OLD",
				records: stored ? ["user:OLD", "user:NEW"] : ["user:OLD"],
			});
		},
	);
});

describe("a checked title store on a store that indexes its writes", () => {
	it("writes nothing behind a write of the same store the backend refused", async () => {
		const titles: Array<string | undefined> = [];
		class RefusingBackend extends MemoryBackend {
			refuse = false;
			override append(path: string, line: string): Promise<void> {
				if (!this.refuse) return super.append(path, line);
				this.refuse = false;
				return Promise.reject(new SessionWriteConflictError(path, 0, 1));
			}
			override updateSessionTitle(...args: unknown[]): Promise<void> {
				titles.push((args[1] as SessionTitleUpdate).title);
				return Promise.resolve();
			}
		}
		const backend = new RefusingBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = "/sessions/checked.jsonl";
		await storage.writeText(file, '{"type":"session"}\n');
		await storage.drain();

		// The backend refuses the append (another writer's bytes, even of the same length, met it); the title update
		// checked against the size after that append is queued behind it.
		backend.refuse = true;
		const sessionWriter = storage.openWriter(file);
		const appended = sessionWriter.append('{"type":"custom"}\n').catch(() => undefined);
		const expectedSize = storage.statSync(file).size;
		const stored = await storage
			.updateSessionTitle(
				file,
				{ title: "T", source: "user", updatedAt: new Date().toISOString() },
				{ expectedSize },
			)
			.then(
				() => "stored",
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
		await appended;
		await sessionWriter.close().catch(() => undefined);

		expect({ stored, titles }).toEqual({ stored: "SessionWriteConflictError", titles: [] });
	});
});

describe("a checked title store on file storage", () => {
	it("takes the gate an append through a symlink to the journal takes, beside the file the link names", async () => {
		const realDir = dir.join("real");
		const linkDir = dir.join("links");
		fs.mkdirSync(realDir, { recursive: true });
		fs.mkdirSync(linkDir, { recursive: true });
		const real = path.join(realDir, "journal.jsonl");
		const link = path.join(linkDir, "journal.jsonl");
		const updatedAt = new Date().toISOString();
		fs.writeFileSync(real, `${serializeTitleSlot({ title: "OLD", source: "user", updatedAt })}{"type":"session"}\n`);
		fs.symlinkSync(real, link);
		const storage = new FileSessionStorage();

		// Another writer appends through the link; this one checks and writes the title through the file.
		const sessionWriter = storage.openWriter(link);
		await sessionWriter.append('{"type":"custom","id":"c0ffee5c"}\n');
		await sessionWriter.close();
		const expectedSize = fs.statSync(real).size;
		await storage.updateSessionTitle(real, { title: "NEW", source: "user", updatedAt }, { expectedSize });

		// One gate per journal, whichever path names it: none beside the link.
		const gates = (where: string) => fs.readdirSync(where).filter(name => name.endsWith(".lock.os"));
		expect({
			besideLink: gates(linkDir),
			besideFile: gates(realDir),
			title: parseTitleSlotFromContent(fs.readFileSync(real, "utf8"))?.title,
		}).toEqual({ besideLink: [], besideFile: [".journal.jsonl.lock.os"], title: "NEW" });
	});
});
