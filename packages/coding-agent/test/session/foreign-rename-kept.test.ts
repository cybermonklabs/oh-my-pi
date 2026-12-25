/**
 * Another writer renamed a session this manager holds: it appended a `title_change` record and wrote the title slot
 * in place, then let the session go, and this manager's next write took the session over. That write takes the
 * record in. A whole rewrite (a /move, `rewriteEntries`) then writes the title slot, and on SQL storage the stored
 * title, from the title the journal's records give in their journal order: a later rename by either writer stands,
 * and an auto title never replaces a user's. A title stored masked stays masked; a record keeps its place in the
 * journal; a rolled-back /move keeps the rename either leg took in. The main cases run on file storage and on SQL
 * storage (a SQLite file that claims sessions, a client per writer, as each omp process holds its own); the ones
 * that write the journal by hand, as a writer that takes no lease does, and the rollback run on file storage.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import type { SessionTitleSource } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const HELD_VALUE = "zq9-synthetic-service-4821";
const HELD_MARKER = "[REDACTED:env:SERVICE_API_KEY]";

/** A session store; each writer opens its own storage over it. */
interface Store {
	open(): Promise<SessionStorage>;
	close(): Promise<void>;
}

const backends: ReadonlyArray<{ name: string; store(dir: TempDir): Store }> = [
	{
		name: "file storage",
		store: () => ({ open: async () => new FileSessionStorage(), close: async () => {} }),
	},
	{
		name: "SQL storage",
		store(dir) {
			const url = `sqlite:${dir.join("sessions.db")}`;
			const table = `omp_title_${process.pid}_${Date.now().toString(36)}`;
			const clients: SQL[] = [];
			const storages: SqlSessionStorage[] = [];
			return {
				async open() {
					const client = new SQL(url);
					clients.push(client);
					const storage = await SqlSessionStorage.create({ client, table, adapter: "sqlite", claims: true });
					storages.push(storage);
					return storage;
				},
				async close() {
					for (const storage of storages) await storage.drain().catch(() => {});
					if (clients[0]) await dropSessionStoreTables(clients[0], table);
					for (const client of clients) await client.end();
				},
			};
		},
	},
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

/** What a fresh process reads for `file`: the title, and the journal's `title_change` records in order. */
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
			await theirs.manager.close();

			const after = await reopened(file);
			expect({
				sameJournal: oursJournal === file && theirsJournal === file,
				live,
				title: after.title,
				records: after.records,
			}).toEqual({
				sameJournal: true,
				live: "MINE",
				title: "MINE",
				records: ["auto:A0", "user:MINE", "auto:T-AUTO"],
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
	});
}

/** `file` with `record` written just before its line holding the `title_change` record titled `before`. */
async function insertBeforeTitle(file: string, before: string, record: Record<string, unknown>): Promise<void> {
	const lines = (await Bun.file(file).text()).trimEnd().split("\n");
	const at = lines.findIndex(line => line.includes('"type":"title_change"') && line.includes(`"title":"${before}"`));
	if (at < 0) throw new Error(`No title_change record titled ${before}`);
	await Bun.write(file, `${[...lines.slice(0, at), JSON.stringify(record), ...lines.slice(at)].join("\n")}\n`);
}

/** The `title_change` record titled `title` in `file`. */
async function titleRecord(file: string, title: string): Promise<{ id: string; parentId: string; timestamp: string }> {
	const line = (await Bun.file(file).text())
		.split("\n")
		.find(text => text.includes('"type":"title_change"') && text.includes(`"title":"${title}"`));
	if (!line) throw new Error(`No title_change record titled ${title}`);
	return JSON.parse(line) as { id: string; parentId: string; timestamp: string };
}

describe("a journal another writer reordered (file storage)", () => {
	it("keeps this session's rename that the file holds after another writer's earlier one, in that order", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		const ours = await writer(file);
		await ours.manager.setSessionName("MINE", "user");
		await settle(ours.manager, ours.storage);

		// A writer that takes no lease (an older omp, an external tool) puts its rename before this session's.
		const mine = await titleRecord(file, "MINE");
		await insertBeforeTitle(file, "MINE", {
			type: "title_change",
			id: "c0ffee02",
			parentId: mine.parentId,
			timestamp: new Date(Date.parse(mine.timestamp) - 1000).toISOString(),
			title: "THEIRS",
			source: "user",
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

	it("reads this session's renames in the order the file holds them when a writer reorders them", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("OLD", "user");
		const ours = await writer(file);
		const old = await titleRecord(file, "OLD");
		// Two sibling renames, A then B, each a child of OLD.
		await ours.manager.setSessionName("A", "user");
		ours.manager.branch(old.id);
		await ours.manager.setSessionName("B", "user");
		await settle(ours.manager, ours.storage);

		// A writer that takes no lease writes B first, then its own rename, then A.
		const text = await Bun.file(file).text();
		const lines = text.trimEnd().split("\n");
		const isTitle = (line: string, title: string) =>
			line.includes('"type":"title_change"') && line.includes(`"title":"${title}"`);
		const a = lines.find(line => isTitle(line, "A"))!;
		const b = lines.find(line => isTitle(line, "B"))!;
		const theirs = {
			type: "title_change",
			id: "c0ffee05",
			parentId: old.id,
			timestamp: new Date().toISOString(),
			title: "THEIRS",
			source: "user",
		};
		const reordered = [...lines.filter(line => line !== a && line !== b), b, JSON.stringify(theirs), a];
		await Bun.write(file, `${reordered.join("\n")}\n`);

		await ours.manager.rewriteEntries();
		await settle(ours.manager, ours.storage);
		const live = ours.manager.getSessionName();
		await ours.manager.close();

		const after = await reopened(file);
		expect({ live, title: after.title, records: after.records }).toEqual({
			live: "A",
			title: "A",
			records: ["user:OLD", "user:B", "user:THEIRS", "user:A"],
		});
	});

	it("keeps a user title a first adoption gave when a later one takes in only an auto title", async () => {
		store = backends[0]!.store(dir);
		const file = await createTitled("A0", "auto");
		const theirs = await writer(file);
		await renameAndLetGo(await writer(file), "MINE", "user");
		// Its auto title follows MINE in the journal; its write takes MINE in, which stands.
		await theirs.manager.setSessionName("T-AUTO", "auto");
		await settle(theirs.manager, theirs.storage);

		// Another writer's auto title lands between MINE and T-AUTO while this session stays open.
		const mine = await titleRecord(file, "MINE");
		await insertBeforeTitle(file, "T-AUTO", {
			type: "title_change",
			id: "c0ffee03",
			parentId: mine.id,
			timestamp: new Date(Date.parse(mine.timestamp) + 1).toISOString(),
			title: "F-AUTO",
			source: "auto",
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
});

describe("a /move rolled back after a failed setup step (file storage)", () => {
	it.each([
		{ leg: "the move", renamed: "source" as const },
		{ leg: "the move back", renamed: "destination" as const },
	])("keeps another writer's rename that $leg takes in", async ({ renamed }) => {
		store = backends[0]!.store(dir);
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
			const last = JSON.parse((await Bun.file(moved).text()).trimEnd().split("\n").at(-1)!) as { id: string };
			const record = {
				type: "title_change",
				id: "c0ffee04",
				parentId: last.id,
				timestamp: new Date().toISOString(),
				title: "NEW",
				previousTitle: "OLD",
				source: "user",
			};
			await fs.promises.appendFile(moved, `${JSON.stringify(record)}\n`);
		}
		const afterMove = ours.manager.getSessionName();
		// The step after the move fails (the cwd change), and its caller rolls the move back, as /move does.
		const setup = Promise.reject(new Error("cwd change failed"));
		await setup.catch(() => ours.manager.rollbackMove(snapshot));
		await settle(ours.manager, ours.storage);
		const live = ours.manager.getSessionName();
		const backAtSource = ours.manager.getSessionFile() === file;
		await ours.manager.close();

		const after = await reopened(file);
		expect({
			afterMove,
			backAtSource,
			destinationGone: !fs.existsSync(moved),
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
