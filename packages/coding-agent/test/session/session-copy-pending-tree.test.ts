/**
 * What a copy of a session's artifacts tree reports about itself, in both directions: a tree that lost a journal
 * never reads as whole, and a tree that was filled never reads as short.
 *
 * - A journal nested under the source is marked at that depth, never under its own basename at the destination
 *   root, where another session's journal of that name would be read as the one that survived.
 * - A source journal that is a link to a journal that is gone holds the fork pending and leaves a mark in the
 *   tree; a path that holds nothing at all is still skipped in silence, and marks nothing (the control).
 * - A marker whose refresh fails still marks what the stale listing names, so a later process reads the loss.
 * - A fork of a tree that is held short inherits the hold: a destination is no more complete than its source.
 * - A retry that fills the tree releases the hold, and a retry that is still short does not.
 * - One destination that vanishes under the copy costs that journal, not the journals after it.
 * - On file storage, which side of a copy raised `ENOENT` decides whether the loss reaches the marker.
 *
 * File storage, the in-memory store and SQLite always; PostgreSQL, MySQL and Redis where
 * `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name a throwaway server.
 */
import { afterEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { listTreeJournals } from "@oh-my-pi/pi-coding-agent/modes/subagent-spend-tracker";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { artifactsCopyPending, copySessionArtifacts } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	artifactsTreeScope,
	FileSessionStorage,
	markUncopiedJournals,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { openLeaseDb } from "./sql-session-lease-fixture";

afterEach(() => vi.restoreAllMocks());

function fault(code: string, message = code): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}

/** Whether `file` is a mark of a derived name: an unreadable source, which has no journal name of its own. */
function isDerivedMark(file: string): boolean {
	return path.basename(file).startsWith("uncopied-");
}

type StoreKind = "file" | "memory" | "sqlite" | "postgres" | "mysql" | "redis";

const STORES: ReadonlyArray<{ kind: StoreKind; url: string | undefined }> = [
	{ kind: "file", url: "file" },
	{ kind: "memory", url: "memory" },
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
];

/** A store of `kind`, and the close that drops whatever it left in a shared server. */
async function openStore(
	kind: StoreKind,
	url: string,
): Promise<{ storage: SessionStorage; close: () => Promise<void> }> {
	if (kind === "file") return { storage: new FileSessionStorage(), close: () => Promise.resolve() };
	if (kind === "memory") return { storage: new MemorySessionStorage(), close: () => Promise.resolve() };
	if (kind === "redis") {
		const client = new RedisClient(url);
		const prefix = `omp-pending-tree:${crypto.randomUUID()}:`;
		const storage = await RedisSessionStorage.create({ client, prefix });
		return {
			storage,
			close: async () => {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
				client.close();
			},
		};
	}
	const db = await openLeaseDb(kind, url);
	// The fixture's temporary directory and tables go with its own disposal.
	return { storage: await db.open({ claims: false }), close: () => db[Symbol.asyncDispose]() };
}

/**
 * Block every way a copy fills a destination tree and every way its loss is marked: the disk or the store that
 * fails the journal is the one that fails the mark's own write, which is the state this fallback exists for.
 * The spies go on the class, not on this instance: the file-tree copier makes a storage of its own, and a spy
 * the instance carries would leave that copy working while the test believes it blocked. Returns the restore.
 */
function blockTreeWrites(storage: SessionStorage): () => void {
	const methods = ["refresh", "writeTextAtomic", "writeLinesAtomic", "copyJournal", "copyIntoEmptyJournal"];
	const spies = methods.flatMap(method => {
		let owner = Object.getPrototypeOf(storage) as Record<string, unknown> | null;
		while (owner && !Object.hasOwn(owner, method)) owner = Object.getPrototypeOf(owner) as typeof owner;
		if (!owner || typeof owner[method] !== "function") return [];
		const target = owner as Record<string, (...args: unknown[]) => unknown>;
		return [spyOn(target, method).mockImplementation(() => Promise.reject(fault("EIO", "tree write blocked")))];
	});
	return () => {
		for (const spy of spies) spy.mockRestore();
	};
}

for (const { kind, url } of STORES.filter(store => store.kind !== "file")) {
	it.skipIf(!url)(
		`marks a journal nested under another spelling of the source key at its own depth (${kind})`,
		async () => {
			using temp = TempDir.createSync(`@omp-pending-nested-${kind}-`);
			const store = await openStore(kind, url ?? "");
			try {
				const { storage } = store;
				// The session's key as its caller spelled it, and its children as the resolved key spells them:
				// one tree in two spellings, which is how a store that keeps keys as given holds a fork's.
				const from = path.relative(process.cwd(), temp.join("src"));
				const resolved = path.resolve(from);
				const to = temp.join("dst");
				await storage.writeTextAtomic(`${resolved}/Worker.jsonl`, "root\n", { spendCost: 2 });
				await storage.writeTextAtomic(`${resolved}/nested/Worker.jsonl`, "nested\n", { spendCost: 5 });
				// The copy placed the root journal and lost the nested one.
				await storage.writeTextAtomic(`${to}/Worker.jsonl`, "root\n", { spendCost: 2 });

				const { unmarked } = await markUncopiedJournals(storage, from, to);
				const mark = `${to}/nested/Worker.jsonl`;
				const journals = await listTreeJournals(storage, `${to}.jsonl`);
				console.log("NESTED_MARK", kind, JSON.stringify({ unmarked, journals, mark }));
				expect({
					unmarked,
					marked: await storage.exists(mark),
					identity: await storage.exists(`${mark}.uncopied`),
					root: await storage.readText(`${to}/Worker.jsonl`),
					listed: journals.includes(mark),
				}).toEqual({ unmarked: [], marked: true, identity: true, root: "root\n", listed: true });
			} finally {
				await store.close();
			}
		},
		30_000,
	);
}

it("holds a fork pending and marks its tree when the source journal links to a journal that is gone", async () => {
	using temp = TempDir.createSync("@omp-pending-symlink-");
	const storage = new FileSessionStorage();
	const real = temp.join("real");
	const link = temp.join("link.jsonl");
	const to = temp.join("dst");
	await storage.writeTextAtomic(`${real}.jsonl`, "source\n");
	await storage.writeTextAtomic(`${real}/Worker.jsonl`, "worker\n", { spendCost: 5 });
	await storage.writeTextAtomic(`${to}/Kept.jsonl`, "kept\n", { spendCost: 3 });
	fs.symlinkSync(`${real}.jsonl`, link);
	// The link's target journal is gone; the tree beside it is not.
	fs.rmSync(`${real}.jsonl`);

	const warn = spyOn(logger, "warn");
	await copySessionArtifacts(link, `${to}.jsonl`, storage);
	const journals = await listTreeJournals(storage, `${to}.jsonl`);
	expect({
		pending: artifactsCopyPending(`${to}.jsonl`),
		warned: warn.mock.calls.some(([message]) => message === "Failed to resolve session artifacts source"),
		kept: journals.includes(`${to}/Kept.jsonl`),
		marked: journals.some(isDerivedMark),
	}).toEqual({ pending: true, warned: true, kept: true, marked: true });

	// The control: a path that holds nothing at all — no file, no link — is still skipped in silence.
	const other = temp.join("other");
	await storage.writeTextAtomic(`${other}/Kept.jsonl`, "kept\n", { spendCost: 3 });
	warn.mockClear();
	await copySessionArtifacts(temp.join("absent.jsonl"), `${other}.jsonl`, storage);
	expect({
		pending: artifactsCopyPending(`${other}.jsonl`),
		warnings: warn.mock.calls.length,
		journals: await listTreeJournals(storage, `${other}.jsonl`),
	}).toEqual({ pending: false, warnings: 0, journals: [`${other}/Kept.jsonl`] });
});

it("marks what the stale listing names when the marker's refresh fails, for a later process to read", async () => {
	using temp = TempDir.createSync("@omp-pending-stale-");
	const endpoint = `sqlite:${temp.join("sessions.sqlite")}`;
	const writer = new SQL(endpoint);
	const later = new SQL(endpoint);
	const from = temp.join("src");
	const to = temp.join("dst");
	const again = temp.join("again");
	try {
		const options = { adapter: "sqlite" as const, table: "pending_session", leaseTable: "pending_lease" };
		const store = await SqlSessionStorage.create({ ...options, client: writer });
		await store.writeTextAtomic(`${from}/Kept.jsonl`, "kept\n", { spendCost: 3 });
		await store.writeTextAtomic(`${from}/Lost.jsonl`, "lost\n", { spendCost: 1.5 });
		await store.refresh(artifactsTreeScope(from, to));
		const target = `${to}/Lost.jsonl`;
		// The copy of Lost fails at its destination write, and the marker's own refresh then fails.
		const writeText = store.writeTextAtomic.bind(store);
		spyOn(store, "writeTextAtomic").mockImplementation(async (file, text, opts) => {
			if (file === target && text !== "") throw fault("EIO", "copy write failed");
			return writeText(file, text, opts);
		});
		const writeLines = store.writeLinesAtomic.bind(store);
		spyOn(store, "writeLinesAtomic").mockImplementation(async (file, lines, opts) => {
			if (file === target) throw fault("EIO", "copy write failed");
			return writeLines(file, lines, opts);
		});
		const refresh = store.refresh.bind(store);
		let refreshes = 0;
		spyOn(store, "refresh").mockImplementation(async scope => {
			refreshes++;
			if (refreshes === 2) throw fault("EIO", "marker refresh failed");
			return refresh(scope);
		});
		await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, store);
		vi.restoreAllMocks();

		// What a later process reads of the tree: only what the store itself holds.
		const fresh = await SqlSessionStorage.create({ ...options, client: later });
		const durable = await listTreeJournals(fresh, `${to}.jsonl`);
		console.log("STALE_REFRESH_MARK", JSON.stringify({ refreshes, durable }));
		expect({
			refreshes,
			copyFailed: (await fresh.readText(target).catch(() => "")) !== "lost\n",
			durableMark: durable.includes(target),
			markIdentity: await fresh.exists(`${target}.uncopied`),
		}).toEqual({ refreshes: 2, copyFailed: true, durableMark: true, markIdentity: true });

		// A second fork of the short tree, to a path this process holds no label for, carries the mark with it.
		await copySessionArtifacts(`${to}.jsonl`, `${again}.jsonl`, fresh);
		expect(await listTreeJournals(fresh, `${again}.jsonl`)).toContain(`${again}/Lost.jsonl`);
	} finally {
		await writer.end();
		await later.end();
	}
});

it("copies the journals after a destination that vanished under the copy", async () => {
	using temp = TempDir.createSync("@omp-pending-abort-");
	const storage = new MemorySessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	await storage.writeTextAtomic(`${from}.jsonl`, "source\n");
	await storage.writeTextAtomic(`${from}/A.jsonl`, "a\n", { spendCost: 1 });
	await storage.writeTextAtomic(`${from}/Z.jsonl`, "z\n", { spendCost: 2 });
	await storage.writeTextAtomic(`${to}/A.jsonl`, "");
	const exists = storage.exists.bind(storage);
	let removed = false;
	spyOn(storage, "exists").mockImplementation(async file => {
		const was = await exists(file);
		if (file === `${to}/A.jsonl` && was && !removed) {
			await storage.unlink(file);
			removed = true;
		}
		return was;
	});
	await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, storage);
	vi.restoreAllMocks();

	const spend = await storage.readSpend([`${to}/Z.jsonl`]);
	expect({
		removed,
		z: await storage.readText(`${to}/Z.jsonl`).catch(() => "<absent>"),
		zSpend: spend.get(`${to}/Z.jsonl`),
	}).toEqual({ removed: true, z: "z\n", zSpend: 2 });
});

it("reaches the marker when a filesystem destination vanishes inside the repair", async () => {
	using temp = TempDir.createSync("@omp-pending-side-");
	const storage = new FileSessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	const target = `${to}/Lost.jsonl`;
	await storage.writeTextAtomic(`${from}.jsonl`, "source\n");
	await storage.writeTextAtomic(`${from}/Lost.jsonl`, "lost\n", { spendCost: 1.5 });
	await storage.writeTextAtomic(`${to}/Kept.jsonl`, "kept\n", { spendCost: 3 });
	// Occupied, so the directory copier leaves it to the storage copier's repair pass.
	await storage.writeTextAtomic(target, "occupied\n");
	spyOn(storage, "copyIntoEmptyJournal").mockImplementation(async () => {
		await storage.unlink(target);
		throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT", path: target });
	});
	await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, storage);
	vi.restoreAllMocks();

	const spend = await storage.readSpend([target]);
	expect({
		listed: (await listTreeJournals(storage, `${to}.jsonl`)).includes(target),
		unknownSpend: spend.has(target) && spend.get(target) === undefined,
	}).toEqual({ listed: true, unknownSpend: true });
});

it("treats a filesystem source that vanished inside the repair as a skipped copy", async () => {
	using temp = TempDir.createSync("@omp-pending-source-");
	const storage = new FileSessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	await storage.writeTextAtomic(`${from}.jsonl`, "source\n");
	await storage.writeTextAtomic(`${from}/A.jsonl`, "a\n", { spendCost: 1 });
	await storage.writeTextAtomic(`${to}/A.jsonl`, "occupied\n");
	spyOn(storage, "copyIntoEmptyJournal").mockImplementation(async source => {
		throw Object.assign(new Error(`ENOENT: ${source}`), { code: "ENOENT", path: source });
	});
	const warn = spyOn(logger, "warn");
	await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, storage);
	const warned = warn.mock.calls.some(([message]) => message === "Failed to copy subagent transcripts");
	vi.restoreAllMocks();
	expect({ warned, pending: artifactsCopyPending(`${to}.jsonl`) }).toEqual({ warned: false, pending: false });
});

for (const { kind, url } of STORES) {
	it.skipIf(!url)(
		`carries the hold of a loss it could not mark into a fork of the short tree (${kind})`,
		async () => {
			using temp = TempDir.createSync(`@omp-pending-fork-${kind}-`);
			const store = await openStore(kind, url ?? "");
			try {
				const { storage } = store;
				const first = temp.join("first.jsonl");
				const second = temp.join("second.jsonl");
				const third = temp.join("third.jsonl");
				await storage.writeTextAtomic(first, "source\n");
				await storage.writeTextAtomic(`${temp.join("first")}/Worker.jsonl`, "worker\n", { spendCost: 4 });

				const restore = blockTreeWrites(storage);
				await copySessionArtifacts(first, second, storage);
				restore();
				const held = artifactsCopyPending(second);

				await copySessionArtifacts(second, third, storage);
				const forked = artifactsCopyPending(third);
				console.log("FORK_OF_SHORT_TREE", kind, JSON.stringify({ held, forked }));
				expect({ held, forked }).toEqual({ held: true, forked: true });
			} finally {
				await store.close();
			}
		},
		30_000,
	);
}

for (const { kind, url } of STORES) {
	it.skipIf(!url)(
		`releases the hold only once a retry has filled the tree (${kind})`,
		async () => {
			using temp = TempDir.createSync(`@omp-pending-retry-${kind}-`);
			const store = await openStore(kind, url ?? "");
			try {
				const { storage } = store;
				const from = temp.join("src.jsonl");
				const to = temp.join("dst.jsonl");
				const journal = `${temp.join("src")}/Worker.jsonl`;
				const copied = `${temp.join("dst")}/Worker.jsonl`;
				await storage.writeTextAtomic(from, "source\n");
				await storage.writeTextAtomic(journal, "worker\n", { spendCost: 4 });

				const restore = blockTreeWrites(storage);
				await copySessionArtifacts(from, to, storage);
				const afterLoss = artifactsCopyPending(to);
				// A retry that is still short releases nothing.
				await copySessionArtifacts(from, to, storage);
				const afterShortRetry = artifactsCopyPending(to);
				restore();

				await copySessionArtifacts(from, to, storage);
				const after = {
					pending: artifactsCopyPending(to),
					body: await storage.readText(copied),
					spend: (await storage.readSpend?.([copied]))?.get(copied),
					journals: await listTreeJournals(storage, to),
				};
				console.log("RETRY_RELEASE", kind, JSON.stringify({ afterLoss, afterShortRetry, ...after }));
				expect({ afterLoss, afterShortRetry, ...after }).toEqual({
					afterLoss: true,
					afterShortRetry: true,
					pending: false,
					body: "worker\n",
					spend: 4,
					journals: [copied],
				});
			} finally {
				await store.close();
			}
		},
		30_000,
	);
}
