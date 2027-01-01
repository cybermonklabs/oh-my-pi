/**
 * Two omp processes on one SQL database, each with its own session storage thread: this process's thread (the real
 * entry with the faults of `./fixtures/storage-thread-fault-entry.ts`) and the peer's, a process of its own
 * (`./fixtures/sql-two-process-peer.ts`, `StorageThreadHost.start` as the CLI opens it). What the peer writes reaches
 * this thread only through the database, so no record of this thread can show it.
 *
 * - Replacement after a delete with an unread outcome: this process's worker client spooled an entry on a transcript,
 *   main deleted the transcript, the reply was lost and the first read of the outcome failed. The peer then writes a
 *   transcript at the key. This thread's takeover must not write the entry into the peer's transcript: the deleted
 *   transcript is the one it was accepted for. The peer writes by two of its code paths: its own takeover of a dead
 *   worker, which makes the file from the worker's spool where the store holds none, and a transcript copy to a free
 *   key. Red: the peer's transcript has the same header and the same bytes as the deleted one. Controls: another
 *   session's header, and the same header with another history the entry cannot follow. A longer body with the same
 *   header (the deleted transcript's bytes and one more entry) is in-thread evidence: a delete that records what it
 *   removed tells it apart without any store witness.
 * - Size fence of the takeover's whole-body write: this thread's takeover read the transcript, and before its write
 *   reaches the store the peer rewrites the transcript whole. Red: the peer's body has the same size and other bytes;
 *   the takeover's write, fenced on the size alone, replaces it. Control: a body of another size, which the fence
 *   refuses.
 *
 * Every row reads the store's bytes at the end. PostgreSQL and the MySQL family (whichever `OMP_TEST_SQL_MYSQL_URL`
 * names). The keys name no session stem, so no lease covers them, as in `./storage-thread-takeover.test.ts`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase } from "./sql-session-lease-fixture";

const BACKENDS: readonly { adapter: SqlSessionStorageAdapter; url: string | undefined }[] = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

const PEER_FIXTURE = path.join(import.meta.dir, "fixtures", "sql-two-process-peer.ts");

/** The exit's bound in these rows: long enough for every takeover a row lets finish. */
const EXIT_BOUND_MS = 4_000;

/** How long the peer process may take for one step (its start opens a store of its own). */
const PEER_STEP_MS = 30_000;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

interface Entry {
	readonly id: string;
	readonly parentId: string | null;
	readonly line: string;
}

/** A session's header line, as a manager writes it first. */
function header(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, cwd: "/two-process" })}\n`;
}

/** One entry a manager made, as its spool holds it. */
function entry(id: string, parentId: string | null, data: string): Entry {
	return { id, parentId, line: `${JSON.stringify({ type: "custom", id, parentId, customType: "witness", data })}\n` };
}

/** A client of `thread` driven from this thread, as main's own client is (no spool). */
function client(thread: FaultThread, name: string): RemoteSessionStorage {
	const { ends } = thread.clientEnds(name);
	return new RemoteSessionStorage(ends, thread.capabilities, { onSyncFailure: err => err });
}

/**
 * Close `peer` as the host does when its worker ends, and return once the thread has taken the close in: the shared
 * coordination slot the peer set clears only then.
 */
async function closeClient(thread: FaultThread, main: RemoteSessionStorage, peer: RemoteSessionStorage): Promise<void> {
	peer.coordination.put("two-process-row", peer.client, true);
	expect(await peer.coordination.get("two-process-row", peer.client)).toBe(true);
	const cleared = main.coordination.whenClear("two-process-row", peer.client);
	peer.close(`the row ended ${peer.client}`);
	thread.clientClosed(peer.client);
	await cleared;
}

/** What this process's store holds at `path`, read again from the database, or `absent`. */
async function stored(main: RemoteSessionStorage, path: string): Promise<string> {
	await main.refresh?.({ paths: [path] });
	return main.readText(path).then(
		text => text,
		(error: Error) => (error.message.includes("ENOENT") ? "absent" : error.message),
	);
}

/** The peer's outcome line (see the fixture). */
interface PeerOutcome {
	readonly stored: string;
	readonly accepted?: boolean;
	readonly copied?: boolean;
	readonly free?: boolean;
	readonly written?: boolean;
	readonly spool?: Record<string, unknown>;
}

interface PeerProcess {
	/** Run the peer's second step; resolves with its outcome once it printed it. */
	go(): Promise<PeerOutcome>;
}

/** Start the peer process on `spec` (see the fixture) and return once it printed `PEER-READY`. */
async function startPeer(spec: Record<string, unknown>): Promise<PeerProcess> {
	const child = Bun.spawn([process.execPath, PEER_FIXTURE], {
		cwd: path.join(import.meta.dir, "..", ".."),
		env: { ...process.env, TWO_PROCESS_SPEC: JSON.stringify(spec) },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	cleanups.push(async () => {
		child.kill();
		await child.exited;
	});
	const stderr = new Response(child.stderr).text();
	const lines: string[] = [];
	// Renewed each time the peer prints: a waiter awaits the next output, or the end of it.
	let output = Promise.withResolvers<void>();
	let ended = false;
	void (async () => {
		const decoder = new TextDecoder();
		let buffered = "";
		for await (const chunk of child.stdout) {
			buffered += decoder.decode(chunk, { stream: true });
			for (let end = buffered.indexOf("\n"); end !== -1; end = buffered.indexOf("\n")) {
				lines.push(buffered.slice(0, end));
				buffered = buffered.slice(end + 1);
			}
			output.resolve();
			output = Promise.withResolvers<void>();
		}
		ended = true;
		output.resolve();
	})();
	const failure = async (what: string): Promise<Error> => {
		child.kill();
		const exited = await child.exited;
		return new Error(
			`the peer process ${what} (exit ${exited})\nstdout:\n${lines.join("\n")}\nstderr:\n${await stderr}`,
		);
	};
	const next = async (prefix: string): Promise<string> => {
		// The peer is a real process that opens a store of its own: this bound only turns a hung peer into a failure
		// that shows its output, no step waits on it.
		const bound = Promise.withResolvers<"bound">();
		const timer = setTimeout(() => bound.resolve("bound"), PEER_STEP_MS);
		try {
			for (;;) {
				const index = lines.findIndex(line => line.startsWith(prefix) || line.startsWith("PEER-ERROR"));
				if (index !== -1) {
					const line = lines[index] ?? "";
					if (line.startsWith("PEER-ERROR")) throw await failure("failed");
					lines.splice(index, 1);
					return line.slice(prefix.length).trim();
				}
				if (ended) throw await failure(`ended before ${prefix}`);
				if ((await Promise.race([output.promise, bound.promise])) === "bound") {
					throw await failure(`printed no ${prefix} within ${PEER_STEP_MS} ms`);
				}
			}
		} finally {
			clearTimeout(timer);
		}
	};
	await next("PEER-READY");
	return {
		async go() {
			child.stdin.write("go\n");
			await child.stdin.flush();
			const outcome = JSON.parse(await next("PEER-OUTCOME")) as PeerOutcome;
			const code = await child.exited;
			if (code !== 0) throw await failure("ended non-zero after its outcome");
			return outcome;
		},
	};
}

/** One result line per row, for the report: the row, the backend and what it read. */
function report(row: string, adapter: string, result: Record<string, unknown>): void {
	console.log(`TWO-PROCESS-RESULT ${JSON.stringify({ row, adapter, ...result })}`);
}

/** The transcript the peer writes after the delete: the same as the deleted one, or another. */
type Replacement = "same" | "header" | "bytes" | "longer";

const HEADER = header("two-process-witness");
const MADE = entry("b2000001", null, "made before the delete");
/** The entry this process's worker spooled: it follows `MADE`. */
const SPOOLED = entry("b2000002", "b2000001", "accepted by this process's worker");
const OTHER = entry("b2000003", null, "another history");
const LATER = entry("b2000004", "b2000001", "written by the peer after the deleted bytes");

/** The deleted transcript. */
const ORIGINAL = HEADER + MADE.line;

/** The peer's transcript for `kind`, as a header and entries. */
function replacementOf(kind: Replacement): { prefix: string; entries: Entry[] } {
	switch (kind) {
		case "same":
			return { prefix: HEADER, entries: [MADE] };
		case "header":
			return { prefix: header("two-process-other"), entries: [MADE] };
		case "bytes":
			return { prefix: HEADER, entries: [OTHER] };
		case "longer":
			return { prefix: HEADER, entries: [MADE, LATER] };
	}
}

const REPLACEMENT_NAMES: Record<Replacement, string> = {
	same: "the same header and the same bytes",
	header: "another session's header (control)",
	bytes: "the same header and another history (control)",
	longer: "the same header and the deleted bytes with one more entry (in-thread)",
};

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`two processes with a storage thread each on one database (${adapter})`, () => {
		const open = async () => {
			const db = await cliDatabase(adapter, url ?? "");
			cleanups.push(async () => {
				await db[Symbol.asyncDispose]();
			});
			const tmp = TempDir.createSync("@sql-two-process-");
			cleanups.push(() => tmp.removeSync());
			const thread = await startFaultThread(db.dsn);
			cleanups.push(() => thread.terminate());
			return { db, thread, main: client(thread, "main"), worker: thread.client("worker"), dir: tmp.path() };
		};

		// Replacement after a delete with an unread outcome (see the module doc), for each way the peer writes.
		for (const mechanism of ["takeover", "copy"] as const) {
			for (const kind of ["same", "header", "bytes", "longer"] as const) {
				it(`writes no entry of a deleted transcript into the ${mechanism === "takeover" ? "peer's takeover-made" : "peer's copied"} transcript with ${REPLACEMENT_NAMES[kind]}`, async () => {
					const { db, thread, main, worker, dir } = await open();
					const key = `${dir}/undecided-deleted.jsonl`;
					const source = `${dir}/copy-source.jsonl`;
					const { prefix, entries } = replacementOf(kind);
					const replacement = prefix + entries.map(e => e.line).join("");
					if (kind === "same") expect(replacement).toBe(ORIGINAL);
					await main.writeText(key, ORIGINAL);
					expect(worker.spoolAccept?.(key, [SPOOLED], HEADER, true)).toBe(true);
					const peer = await startPeer(
						mechanism === "takeover"
							? { dsn: db.dsn, mode: "takeover", path: key, prefix, entries }
							: kind === "same"
								? { dsn: db.dsn, mode: "copy", path: key, source, copyFrom: key }
								: { dsn: db.dsn, mode: "copy", path: key, source, sourceText: replacement },
					);
					await thread.fault("undecided-unlinks");
					await expect(main.unlink(key)).rejects.toThrow("the reply was lost after the store deleted");
					const afterDelete = await stored(main, key);
					const peerOutcome = await peer.go();
					await closeClient(thread, main, worker);
					const exit = await main.drainAndRelease(EXIT_BOUND_MS);
					const after = await stored(main, key);
					report(`replacement-${mechanism}-${kind}`, adapter, {
						afterDelete,
						peer: peerOutcome,
						exit: exit.spool,
						after,
					});
					// The delete removed the transcript, and the peer wrote its replacement there.
					expect({ afterDelete, peerStored: peerOutcome.stored }).toEqual({
						afterDelete: "absent",
						peerStored: replacement,
					});
					expect({
						stored: after,
						entryWritten: after.includes(SPOOLED.line),
						confirmed: exit.spool.confirmed,
					}).toEqual({ stored: replacement, entryWritten: false, confirmed: 0 });
				}, 60_000);
			}
		}

		// Size fence of the takeover's whole-body write (see the module doc).
		for (const sameSize of [true, false]) {
			it(`keeps the peer's whole rewrite that lands between the takeover's read and its write, ${sameSize ? "of the same size" : "of another size (control)"}`, async () => {
				const { db, thread, main, worker, dir } = await open();
				const key = `${dir}/takeover-held.jsonl`;
				const made = entry("b3000001", null, "made before the rewrite aaaa");
				const rewritten = entry("b3000001", null, `made before the rewrite ${sameSize ? "bbbb" : "bbbbbbbb"}`);
				const spooled = entry("b3000002", "b3000001", "accepted by this process's worker");
				const original = HEADER + made.line;
				const rewrite = HEADER + rewritten.line;
				expect(Buffer.byteLength(rewrite) === Buffer.byteLength(original)).toBe(sameSize);
				await main.writeText(key, original);
				expect(worker.spoolAccept?.(key, [spooled], HEADER, true)).toBe(true);
				const peer = await startPeer({
					dsn: db.dsn,
					mode: "rewrite",
					path: key,
					body: rewrite,
					expectedSize: Buffer.byteLength(original),
				});
				await thread.fault("hold-takeover-write");
				await closeClient(thread, main, worker);
				await thread.held("takeover-write");
				const peerOutcome = await peer.go();
				await thread.fault("release-takeover-write");
				await thread.held("takeover-write-settled");
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const after = await stored(main, key);
				report(`size-fence-${sameSize ? "same" : "other"}`, adapter, {
					peer: peerOutcome,
					exit: exit.spool,
					after,
				});
				expect(peerOutcome.stored).toBe(rewrite);
				expect({ rewriteKept: after.startsWith(rewrite), madeBack: after.includes(made.line) }).toEqual({
					rewriteKept: true,
					madeBack: false,
				});
			}, 60_000);
		}
	});
}
