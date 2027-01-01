/**
 * Child process of session-close-own-files.test.ts, on PostgreSQL: session B's last write is held past the exit's 7 s
 * wait for queued writes, so the store's lease release at exit stops waiting for it while it is still queued, and
 * the write goes on afterwards, while the process still runs (a last exit callback of this script holds the pass
 * open). Does any other process write B's session meanwhile, and is the write stored whole?
 *
 * Usage: bun session-exit-lease-child.ts DIR DSN MODE OWNER
 * - MODE `queued`: the write is held before it is sent (it waits for the blob its entry names). MODE `sent`: the
 *   write is held in its transaction, after its fence (another connection locks the parts table).
 * - OWNER `other`: before the write goes on, another process opens B's session and appends to it; it is given 3 s.
 *   OWNER `none`: nobody opens it.
 * Writes `DIR/after.json` with what it saw, then ends through postmortem.
 *
 * As that other process: bun session-exit-lease-child.ts take DSN TABLE FILE DIR. It prints `ready` and the file its
 * entry went to once that entry is stored, and closes once its stdin ends.
 */
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { SessionManager } from "../../src/session/session-manager";
import { sessionLeaseId } from "../../src/session/session-storage";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";

const userTurn = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const errorName = (error: unknown): string => (error instanceof Error ? error.name : String(error));

if (process.argv[2] === "take") {
	const [, , , dsn, table, file, dir] = process.argv;
	const storage = await SqlSessionStorage.create({
		client: new SQL(dsn),
		table,
		leaseTable: `${table}_leases`,
		claims: true,
	});
	const taker = await SessionManager.open(file, undefined, storage, { initialCwd: dir, suppressBreadcrumb: true });
	taker.appendMessage(userTurn("NEW OWNER ENTRY"));
	const write = await taker.flush().then(() => "settled", errorName);
	process.stdout.write(`ready ${JSON.stringify({ at: taker.getSessionFile(), write })}\n`);
	await new Response(Bun.stdin.stream()).text();
	await taker.close().catch(() => undefined);
	await postmortem.exitAfterCleanup(0);
}

const [dir, dsn, mode, owner] = process.argv.slice(2);
const table = `exit_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const storage = await SqlSessionStorage.create({
	client: new SQL(dsn),
	table,
	leaseTable: `${table}_leases`,
	claims: true,
});
await storage.refresh();
const probe = new SQL(dsn);

const data = Buffer.from(`a session image ${crypto.randomUUID()}`);
const hash = new Bun.SHA256().update(data).digest("hex");
const tier = storage.blobTier as unknown as {
	store(hash: string, data: Buffer, mimeType: string | undefined): void;
	land(hashes?: Iterable<string>): Promise<void>;
};
tier.store(hash, data, "image/png");
await tier.land([hash]);
const land = tier.land.bind(tier);
const gate = Promise.withResolvers<void>();
const reached = Promise.withResolvers<void>();
tier.land = async hashes => {
	const named = hashes === undefined ? [] : [...hashes];
	if (named.includes(hash)) {
		reached.resolve();
		await gate.promise;
	}
	return land(hashes === undefined ? undefined : named);
};

const sessions = path.join(dir, "sessions");
const a = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
a.appendMessage(userTurn("A: the session the mode closes"));
await a.ensureOnDisk();
await a.flush();
const b = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
b.appendMessage(userTurn("B: first entry"));
await b.ensureOnDisk();
await b.flush();
const file = b.getSessionFile() as string;
const leaseId = sessionLeaseId(file) ?? b.getSessionId();
const count = async (query: string, values: unknown[] = []): Promise<number> => {
	const rows = (await probe.unsafe(query, values)) as Array<{ n: unknown }>;
	return Number(rows[0]?.n);
};
const leaseRows = () => count(`SELECT COUNT(*) AS n FROM ${table}_leases WHERE session_id = $1`, [leaseId]);
const stored = async (): Promise<string> => {
	const rows = (await probe.unsafe(`SELECT content FROM ${table} WHERE path = $1`, [file])) as Array<{
		content: string;
	}>;
	const parts = (await probe.unsafe(`SELECT content FROM ${table}_parts WHERE path = $1 ORDER BY start_offset`, [
		file,
	])) as Array<{ content: string }>;
	return rows.map(row => String(row.content)).join("") + parts.map(part => String(part.content)).join("");
};
const until = async (done: () => Promise<boolean>, ms: number): Promise<boolean> => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await done()) return true;
		await Bun.sleep(50);
	}
	return done();
};

const unlock = Promise.withResolvers<void>();
if (mode === "queued") {
	b.appendMessage(userTurn(`B: LAST ENTRY with blob:sha256:${hash}`));
	await reached.promise;
} else {
	const locker = new SQL(dsn, { max: 1 });
	const locked = Promise.withResolvers<void>();
	void locker.begin(async transaction => {
		await transaction.unsafe(`LOCK TABLE ${table}_parts IN EXCLUSIVE MODE`);
		locked.resolve();
		await unlock.promise;
	});
	await locked.promise;
	b.appendMessage(userTurn("B: LAST ENTRY"));
	// Sent: the append waits in its transaction for the parts table's lock, after its fence share-locked the lease row.
	const waiting = `SELECT COUNT(*) AS n FROM pg_locks WHERE NOT granted AND relation = '${table}_parts'::regclass`;
	if (!(await until(async () => (await count(waiting)) > 0, 10_000)))
		throw new Error("the append never waited in its transaction");
}
void b.close().catch(() => undefined);
postmortem.register("mode-session", () => a.close());
postmortem.register(
	"after-the-lease-release",
	async () => {
		const seen: Record<string, unknown> = { mode, owner };
		// The release, which started with this callback, has stopped waiting for B's write by now, and a delete of the
		// row would have ended within its 2 s bound.
		await Bun.sleep(2_600);
		seen.rowKept = (await leaseRows()) === 1;
		let taker: Bun.Subprocess<"pipe", "pipe", "inherit"> | undefined;
		if (owner === "other") {
			taker = Bun.spawn([process.execPath, import.meta.path, "take", dsn, table, file, dir], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
			});
			// The other process waits while this store's lease row is fresh, or moves to a session of its own.
			const reader = taker.stdout.getReader();
			const readLine = async (): Promise<string> => {
				let line = "";
				while (!line.includes("\n")) {
					const chunk = await reader.read();
					if (chunk.done) break;
					line += new TextDecoder().decode(chunk.value);
				}
				return line.trim();
			};
			seen.taker = await Promise.race([readLine(), Bun.sleep(3_000).then(() => "still waiting")]);
			seen.before = await stored();
		}
		// The lease rows of B's session that the held write meets.
		seen.rowsBeforeWrite = await leaseRows();
		gate.resolve();
		unlock.resolve();
		seen.write = await storage.drain(file).then(() => "settled", errorName);
		seen.content = await stored();
		if (taker) {
			// The other process stays open until the held write has run. One still waiting for the lease is stopped.
			if (seen.taker === "still waiting") taker.kill();
			else taker.stdin.end();
			await taker.exited;
		}
		await Bun.write(path.join(dir, "after.json"), JSON.stringify({ table, file, ...seen }));
	},
	{ exitOnly: true, afterOthers: true, deadlineMs: 20_000 },
);
await postmortem.exitAfterCleanup(0);
