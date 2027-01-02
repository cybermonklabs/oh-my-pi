/**
 * Child process of unsent-exit-records.test.ts: a process exits with sessions whose last entries its SQL store never
 * stored, and the next process opens them.
 *
 * Usage: bun unsent-exit-child.ts DIR MODE [DSN]
 * - MODE `exit`: sessions B, C, D and E store their first entries (E's is 64 KiB long); then every statement on a
 *   session transcript fails as a lost connection does. B appends its last entry and its close is refused, so B's
 *   transcript is held; C appends its last entry, whose write is refused too. D and E append their last entries, are
 *   renamed and stop request capture, so each owes a whole rewrite for its title slot and header; a whole record is
 *   kept only up to 32 KiB of stored transcript here (`SessionManager.unsentWholeRecordMaxBytes`), which D's fits and
 *   E's does not.
 * - MODE `closing`: session B stores its first entry, then appends its last one, whose write the store never ends (it
 *   waits at the blob it names, as a write to a stalled store does), and closes: the close still runs at the exit.
 * - MODE `torn`: on a file store, session B stores its first entry; then the first bytes of an append land after it, as
 *   a full disk leaves them, the disk fills, and B appends its last entry and closes, refused: B holds a transcript
 *   longer than the entries the store confirmed. Any owed edit lets a tail in place of a whole record here.
 * - MODE `gone`: as `torn`, but B's file is deleted in place of the torn append: B holds no stored transcript.
 * - MODE `renamed`: on a file store, session B stores its first entry; then the disk fills, and B appends its last
 *   entry, is renamed and stops request capture, all refused, and stays open: no whole record is kept here, so B
 *   keeps a tail with its head.
 * - MODE `readopt`: after `renamed`, on a file store that refuses every whole write, opens B with exit records on:
 *   the open stores B's tail, and B takes its head, whose whole write is refused; B stays open. The child writes
 *   `DIR/readopt.json` with the records before and after the open, the title and stop B holds, and B's stored
 *   transcript, then exits through postmortem.
 * - MODE `reopen`: with a store that takes every write (the file store after `torn` or `gone`), opens each session of
 *   `files.json` twice with exit records on, as the next two starts of each session do, and writes
 *   `DIR/reopened.json` with the entries the first open loaded and, for each open, the title and the request-capture
 *   stop it loaded.
 * - DSN: a PostgreSQL URL; without one, a SQLite file in DIR.
 * In `exit` and `closing`, every last entry holds a secret of the global secrets.yml; the child writes `DIR/files.json`
 * with the table, the files, how B's close ended and whether B holds its transcript, then exits through postmortem, as
 * `/exit` does, with exit records kept in `DIR/unsent-sessions`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "../../src/session/session-storage";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";
import { installFullDisk } from "../helpers/refusing-session-stores";

/** The secret every last entry holds; unsent-exit-records.test.ts looks for it by the same text. */
const UNSENT_EXIT_SECRET = "unsent-exit-secret-6f1d2c9a";

const [dir, mode, dsn] = process.argv.slice(2);
const userTurn = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const records = path.join(dir, "unsent-sessions");
const sessions = path.join(dir, "sessions");
const filesJson = path.join(dir, "files.json");
const sql = new SQL(dsn ?? `sqlite://${path.join(dir, "sessions.db")}`);

/** A store on a new table whose every statement `client` sees first, and exit records on. */
async function exitingStore(client: SqlSessionStorageClientLike) {
	const table = `unsent_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const storage = await SqlSessionStorage.create({ client, table, leaseTable: `${table}_leases`, claims: true });
	await storage.refresh();
	SessionManager.keepUnsentAtExit(records);
	const agentDir = path.join(dir, "mask-agent");
	await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: "${UNSENT_EXIT_SECRET}"\n`);
	const open = async (name: string, first = `${name}: first entry`): Promise<SessionManager> => {
		const manager = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
		manager.setStoreMasking({ enabled: () => true, agentDir });
		manager.appendMessage(userTurn(first));
		await manager.ensureOnDisk();
		await manager.flush();
		return manager;
	};
	return { table, storage, open };
}

type SqlSessionStorageClientLike = Parameters<typeof SqlSessionStorage.create>[0]["client"];

/** The error a statement gets while the database cannot be reached. */
const connectionLost = (): Error =>
	Object.assign(new Error("Failed to connect"), { name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_REFUSED" });

/**
 * `target`, whose statements on a session transcript fail as a lost connection's do while `outage.on` is set, also on
 * a connection it reserves and in a transaction it runs (PostgreSQL runs every transaction on a reserved connection).
 * The lease rows name no transcript, so their statements go on.
 */
function refusing<T extends object>(target: T, outage: { on: boolean }): T {
	return new Proxy(target, {
		get(object, key) {
			const value: unknown = Reflect.get(object, key, object);
			if (typeof value !== "function") return value;
			if (key === "unsafe")
				return (query: string, values?: unknown[]) =>
					outage.on && values?.some(item => typeof item === "string" && item.endsWith(".jsonl"))
						? Promise.reject(connectionLost())
						: value.call(object, query, values);
			if (key === "reserve") return async () => refusing(await value.call(object), outage);
			if (key === "transaction")
				return (callback: (transaction: object) => Promise<void>) =>
					value.call(object, (transaction: object) => callback(refusing(transaction, outage)));
			return value.bind(object);
		},
	});
}

const settled = (promise: Promise<unknown>): Promise<string> =>
	promise.then(
		() => "settled",
		(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
	);

if (mode === "exit") {
	// Only statements on a transcript fail: the lease rows stay writable, so the exit lets the claims go and the next
	// process opens the sessions without waiting for them.
	const outage = { on: false };
	SessionManager.unsentWholeRecordMaxBytes = 32 * 1024;
	const { table, open } = await exitingStore(refusing(sql, outage));
	const b = await open("B");
	const c = await open("C");
	const d = await open("D");
	const e = await open("E", `E: first entry ${"e".repeat(64 * 1024)}`);
	outage.on = true;
	b.appendMessage(userTurn(`B: LAST ENTRY ${UNSENT_EXIT_SECRET}`));
	const closed = await settled(b.close());
	c.appendMessage(userTurn(`C: LAST ENTRY ${UNSENT_EXIT_SECRET}`));
	await c.flush().catch(() => undefined);
	for (const [name, manager] of [
		["D", d],
		["E", e],
	] as const) {
		manager.appendMessage(userTurn(`${name}: LAST ENTRY ${UNSENT_EXIT_SECRET}`));
		await manager.setSessionName(`${name} renamed`, "user").catch(() => false);
		await manager.stopRequestCapture(manager.getSessionId(), "credential-match").catch(() => undefined);
		await manager.flush().catch(() => undefined);
	}
	const file = (manager: SessionManager): string => manager.getSessionFile() ?? "";
	await Bun.write(
		filesJson,
		JSON.stringify({ table, b: file(b), c: file(c), d: file(d), e: file(e), closed, held: b.holdsTranscript() }),
	);
	await postmortem.exitAfterCleanup(0);
} else if (mode === "closing") {
	const { table, storage, open } = await exitingStore(sql);
	const b = await open("B");
	const data = Buffer.from(`a session image ${crypto.randomUUID()}`);
	const hash = new Bun.SHA256().update(data).digest("hex");
	// The blob tier's write path, which the store's type keeps private: a transcript write lands the blobs it names here.
	const tier = storage.blobTier as unknown as {
		store(hash: string, data: Buffer, mimeType: string | undefined): void;
		land(hashes?: Iterable<string>): Promise<void>;
	};
	tier.store(hash, data, "image/png");
	await tier.land([hash]);
	const land = tier.land.bind(tier);
	const reached = Promise.withResolvers<void>();
	tier.land = async hashes => {
		const named = hashes === undefined ? [] : [...hashes];
		if (named.includes(hash)) {
			reached.resolve();
			await new Promise<never>(() => {});
		}
		return land(hashes === undefined ? undefined : named);
	};
	b.appendMessage(userTurn(`B: LAST ENTRY ${UNSENT_EXIT_SECRET} with blob:sha256:${hash}`));
	const closing = settled(b.close());
	await reached.promise;
	await Bun.write(
		filesJson,
		JSON.stringify({ table, b: b.getSessionFile(), c: "", d: "", e: "", closed: "running", held: false }),
	);
	void closing;
	await postmortem.exitAfterCleanup(0);
} else if (mode === "torn" || mode === "gone") {
	SessionManager.keepUnsentAtExit(records);
	SessionManager.unsentWholeRecordMaxBytes = 0;
	const b = SessionManager.create(dir, sessions, new FileSessionStorage(), { suppressBreadcrumb: true });
	b.appendMessage(userTurn("B: first entry"));
	await b.ensureOnDisk();
	await b.flush();
	const file = b.getSessionFile() ?? "";
	installFullDisk(target => target.startsWith(sessions));
	if (mode === "torn") fs.appendFileSync(file, '{"type":"message","id":"torn-append","parentId":');
	else fs.rmSync(file);
	b.appendMessage(userTurn("B: LAST ENTRY"));
	const closed = await settled(b.close());
	await Bun.write(
		filesJson,
		JSON.stringify({ table: "", store: "file", b: file, c: "", d: "", e: "", closed, held: b.holdsTranscript() }),
	);
	await postmortem.exitAfterCleanup(0);
} else if (mode === "renamed") {
	SessionManager.keepUnsentAtExit(records);
	SessionManager.unsentWholeRecordMaxBytes = 0;
	const b = SessionManager.create(dir, sessions, new FileSessionStorage(), { suppressBreadcrumb: true });
	b.appendMessage(userTurn("B: first entry"));
	await b.ensureOnDisk();
	await b.flush();
	installFullDisk(target => target.startsWith(sessions));
	b.appendMessage(userTurn("B: LAST ENTRY"));
	await b.setSessionName("B renamed", "user").catch(() => false);
	await b.stopRequestCapture(b.getSessionId(), "credential-match").catch(() => undefined);
	await b.flush().catch(() => undefined);
	const file = b.getSessionFile() ?? "";
	await Bun.write(
		filesJson,
		JSON.stringify({ table: "", store: "file", b: file, c: "", d: "", e: "", closed: "", held: b.holdsTranscript() }),
	);
	await postmortem.exitAfterCleanup(0);
} else if (mode === "readopt") {
	SessionManager.keepUnsentAtExit(records);
	SessionManager.unsentWholeRecordMaxBytes = 0;
	const files = (await Bun.file(filesJson).json()) as { b: string };
	const refuse = async (): Promise<void> => {
		throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
	};
	FileSessionStorage.prototype.writeLinesAtomic = refuse;
	FileSessionStorage.prototype.writeTextAtomic = refuse;
	const before = fs.readdirSync(records);
	const b = await SessionManager.open(files.b, sessions, new FileSessionStorage());
	await Bun.write(
		path.join(dir, "readopt.json"),
		JSON.stringify({
			before,
			after: fs.readdirSync(records),
			title: b.getSessionName() ?? null,
			stop: b.getHeader()?.requestCaptureStop ?? null,
			stored: fs.readFileSync(files.b, "utf8"),
		}),
	);
	await postmortem.exitAfterCleanup(0);
} else if (mode === "reopen") {
	const files = (await Bun.file(filesJson).json()) as Record<"table" | "b" | "c" | "d" | "e", string> & {
		store?: "file";
	};
	const storage: SessionStorage =
		files.store === "file"
			? new FileSessionStorage()
			: await SqlSessionStorage.create({
					client: sql,
					table: files.table,
					leaseTable: `${files.table}_leases`,
					claims: true,
				});
	await storage.refresh?.();
	SessionManager.keepUnsentAtExit(records);
	const entries: Record<string, string> = {};
	const heads: Record<string, Array<{ title: string | null; stop: string | null }>> = {};
	for (const name of ["b", "c", "d", "e"] as const) {
		if (!files[name]) continue;
		for (const pass of [0, 1]) {
			const manager = await SessionManager.open(files[name], sessions, storage);
			if (pass === 0) entries[name] = JSON.stringify(manager.getEntries());
			(heads[name] ??= []).push({
				title: manager.getSessionName() ?? null,
				stop: manager.getHeader()?.requestCaptureStop ?? null,
			});
			await manager.close();
		}
	}
	await Bun.write(path.join(dir, "reopened.json"), JSON.stringify({ entries, heads }));
	await postmortem.exitAfterCleanup(0);
} else {
	throw new Error(`unknown mode ${mode}`);
}
