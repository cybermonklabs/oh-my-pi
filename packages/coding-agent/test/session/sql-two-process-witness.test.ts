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
 * - Size fence of the takeover: this thread's takeover read the transcript, and before its write reaches the store
 *   the peer rewrites the transcript whole, keeping the entry the spooled one follows. Neither side may lose
 *   anything: the rewrite stays and the spooled entry follows it. The peer's body has the same size and other bytes
 *   (a write fenced on the size alone replaces it), or another size (control: the fence refuses the first write,
 *   and the takeover's next attempt, which reads the transcript again, must land).
 *
 * Every row reads the store's bytes at the end. PostgreSQL and the MySQL family (whichever `OMP_TEST_SQL_MYSQL_URL`
 * names). The keys of the rows above name no session stem, so no lease covers them, as in
 * `./storage-thread-takeover.test.ts`.
 *
 * - Leased size fence: the same schedule on a subagent transcript in a session's artifacts directory, under real
 *   claims. This process holds the session as the session's manager and the subagent's manager on its worker do
 *   (the worker's claim passes to the takeover); both threads run the lease code with short timings
 *   (`./fixtures/sql-two-process-lease.ts`). The peer writes the same-size rewrite in each way it can while the
 *   takeover is held between its read and its write:
 *   - `handoff`: this process's session manager lets its claim go (the takeover still holds the worker's). The peer
 *     claims the session as a manager that opens it does, and, refused, writes without a claim.
 *   - `lapse-take-keep`, `lapse-take-release`: this process's thread stands still past the lease's expiry (no
 *     heartbeat), the peer takes the expired lease, rewrites, and keeps the claim or gives it up; then the thread
 *     runs again and the takeover writes. `lapse-take-header` and `lapse-take-history`: the peer, holding the
 *     lease it took, writes another session's header there, or a history the entry cannot follow.
 *   - `lapse-unclaimed`: the same stall, and the peer writes without a claim, which the fence of a session whose
 *     lease expired lets through. Control `lapse-unclaimed-other`: a rewrite of another size.
 *   - `unstemmed-unclaimed`, `unstemmed-claimed`, `unstemmed-claimed-header`: a subagent transcript in a temporary
 *     artifacts directory (a session with no file), which no session stem names: the worker's claim leases it by
 *     the subagent's own id. The peer writes without a claim, or claims it first.
 *   Each row checks the store at the end: a rewrite that landed is still there, the deleted bytes do not come back,
 *   and the takeover's entry is in its own session's transcript after the history it follows, or reported.
 *
 *   A limit these rows state and do not test: a peer that writes WITHOUT a claim (while this thread's lease has
 *   lapsed, or on a key no session stem names) a body of the same size with another session's header, or with a
 *   history the spooled entry cannot follow, between the takeover's read and its write. A takeover that appends
 *   the missing entries fenced on the size puts the entry into that transcript. No omp path writes a stored
 *   transcript's key without a claim: a transcript copy writes only a key it found free under a new session's stem,
 *   a move renames, and a manager writes under its claim. A peer that claims is refused, or takes the lease, and
 *   then this thread's takeover reports its entries (`lapse-take-header`, `lapse-take-history`,
 *   `unstemmed-claimed-header`).
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { acceptEntries } from "./fixtures/sql-two-process-accept";
import { LEASE } from "./fixtures/sql-two-process-lease";
import { startLeaseThread } from "./fixtures/sql-two-process-lease-host";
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
	readonly claimed?: boolean;
	readonly writeError?: string;
	readonly released?: boolean;
}

interface PeerProcess {
	/** Run the peer's second step; resolves with its outcome once it printed it (and ended, unless it holds). */
	go(): Promise<PeerOutcome>;
	/** Let a peer that holds (`hold`) end; resolves once it ended. */
	end(): Promise<void>;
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
			if (spec.hold) return outcome;
			const code = await child.exited;
			if (code !== 0) throw await failure("ended non-zero after its outcome");
			return outcome;
		},
		async end() {
			child.stdin.write("end\n");
			await child.stdin.flush();
			const code = await child.exited;
			if (code !== 0) throw await failure("ended non-zero after end");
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
/** How this process's worker is attached to the transcripts `HEADER` heads: a verified open of that session. */
const WITNESS_ATTACH = { session: "two-process-witness", create: false } as const;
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

/** The ways the peer writes in the leased rows (see the module doc). */
type LeasedCase =
	| "handoff"
	| "lapse-take-keep"
	| "lapse-take-release"
	| "lapse-take-header"
	| "lapse-take-history"
	| "lapse-unclaimed"
	| "lapse-unclaimed-other"
	| "unstemmed-unclaimed"
	| "unstemmed-claimed"
	| "unstemmed-claimed-header";

const LEASED_NAMES: Record<LeasedCase, string> = {
	handoff: "while the takeover holds the worker's claim after the session's manager let go (handoff)",
	"lapse-take-keep": "after the peer took the lease that lapsed while this thread stood still, and keeps it",
	"lapse-take-release": "after the peer took the lease that lapsed while this thread stood still, and let it go",
	"lapse-take-header": "after the peer took the lapsed lease and wrote another session's header there",
	"lapse-take-history": "after the peer took the lapsed lease and wrote a history the entry cannot follow",
	"lapse-unclaimed": "written without a claim while this thread stood still past the lease's expiry",
	"lapse-unclaimed-other": "written without a claim while this thread stood still, of another size (control)",
	"unstemmed-unclaimed": "written without a claim where no session stem names the transcript",
	"unstemmed-claimed": "written only under a claim where no session stem names the transcript",
	"unstemmed-claimed-header":
		"written only under a claim where no session stem names the transcript, with another session's header",
};

/** What the peer's step does in each leased row: the schedule the row is about (the report has the rest). */
const LEASED_PEER: Record<LeasedCase, Record<string, unknown>> = {
	handoff: { claimed: false, written: false },
	"lapse-take-keep": { claimed: true, written: true },
	"lapse-take-release": { claimed: true, written: true },
	"lapse-take-header": { claimed: true, written: true },
	"lapse-take-history": { claimed: true, written: true },
	"lapse-unclaimed": { written: true },
	"lapse-unclaimed-other": { written: true },
	"unstemmed-unclaimed": { written: true },
	"unstemmed-claimed": { claimed: false },
	"unstemmed-claimed-header": { claimed: false },
};

/** The takeover's outcome for the transcript, as the exit counts it. */
type TakeoverOutcome = "confirmed" | "lost";

/**
 * What the store must hold at the end of each leased row, and what the takeover reports. A rewrite that landed
 * stays (`rewriteKept`) and the deleted bytes do not come back (`madeBack`). The worker's entry is written
 * (`entryWritten`, `confirmed`) where the transcript is still its session's with the history it follows, also after
 * the peer's rewrite, so neither side loses anything; where the peer took the lease, whose holder then owns the
 * session, it is reported (`lost`), whatever the peer wrote there.
 */
const LEASED_FINAL: Record<
	LeasedCase,
	{ rewriteKept: boolean; madeBack: boolean; entryWritten: boolean; takeover: TakeoverOutcome }
> = {
	handoff: { rewriteKept: false, madeBack: true, entryWritten: true, takeover: "confirmed" },
	"lapse-take-keep": { rewriteKept: true, madeBack: false, entryWritten: false, takeover: "lost" },
	"lapse-take-release": { rewriteKept: true, madeBack: false, entryWritten: false, takeover: "lost" },
	"lapse-take-header": { rewriteKept: true, madeBack: false, entryWritten: false, takeover: "lost" },
	"lapse-take-history": { rewriteKept: true, madeBack: false, entryWritten: false, takeover: "lost" },
	"lapse-unclaimed": { rewriteKept: true, madeBack: false, entryWritten: true, takeover: "confirmed" },
	"lapse-unclaimed-other": { rewriteKept: true, madeBack: false, entryWritten: true, takeover: "confirmed" },
	"unstemmed-unclaimed": { rewriteKept: true, madeBack: false, entryWritten: true, takeover: "confirmed" },
	"unstemmed-claimed": { rewriteKept: false, madeBack: true, entryWritten: true, takeover: "confirmed" },
	"unstemmed-claimed-header": { rewriteKept: false, madeBack: true, entryWritten: true, takeover: "confirmed" },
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
					expect(acceptEntries(worker, key, [SPOOLED], HEADER, WITNESS_ATTACH)).toBe(true);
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
				expect(acceptEntries(worker, key, [spooled], HEADER, WITNESS_ATTACH)).toBe(true);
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
				// Neither side loses anything: the rewrite stays, and the entry follows it (its parent is still there).
				expect({
					rewriteKept: after.startsWith(rewrite),
					madeBack: after.includes(made.line),
					entryWritten: after.includes(spooled.line),
				}).toEqual({ rewriteKept: true, madeBack: false, entryWritten: true });
			}, 60_000);
		}

		// Leased size fence (see the module doc): the same schedule under real claims, for each way the peer writes.
		const openLeased = async () => {
			const db = await cliDatabase(adapter, url ?? "");
			cleanups.push(async () => {
				await db[Symbol.asyncDispose]();
			});
			const tmp = TempDir.createSync("@sql-two-process-");
			cleanups.push(() => tmp.removeSync());
			const thread = await startLeaseThread(db.dsn);
			cleanups.push(() => thread.terminate());
			return { db, thread, main: client(thread, "main"), worker: thread.client("worker"), dir: tmp.path() };
		};
		for (const kind of Object.keys(LEASED_NAMES) as LeasedCase[]) {
			it(`keeps the peer's whole rewrite of a claimed subagent transcript ${LEASED_NAMES[kind]}`, async () => {
				const { db, thread, main, worker, dir } = await openLeased();
				const stemmed = !kind.startsWith("unstemmed");
				const sessionId = crypto.randomUUID();
				const agentId = crypto.randomUUID();
				const stem = path.join(dir, `2027-01-01T00-00-00-000Z_${sessionId}`);
				const parentFile = `${stem}.jsonl`;
				const key = stemmed
					? path.join(stem, "takeover-held.jsonl")
					: path.join(dir, "omp-task-lease", "takeover-held.jsonl");
				const agentHeader = header(agentId);
				// The peer's rewrite: the same header and history with other bytes of the same size, or of another size
				// (control), or the same size with another session's header, or with a history the entry cannot follow.
				const variant = kind.endsWith("-header")
					? "header"
					: kind.endsWith("-history")
						? "history"
						: kind === "lapse-unclaimed-other"
							? "longer"
							: "same";
				const made = entry("b4000001", null, "made before the rewrite aaaa");
				const rewritten =
					variant === "history"
						? entry("b4000003", null, "made before the rewrite bbbb")
						: entry("b4000001", null, `made before the rewrite ${variant === "longer" ? "bbbbbbbb" : "bbbb"}`);
				const spooled = entry("b4000002", "b4000001", "accepted by this process's worker");
				const original = agentHeader + made.line;
				const rewrite = (variant === "header" ? header(crypto.randomUUID()) : agentHeader) + rewritten.line;
				expect(Buffer.byteLength(rewrite) === Buffer.byteLength(original)).toBe(variant !== "longer");
				// This process holds the session as the session's manager and the subagent's manager on its worker do.
				const releaseParent = stemmed ? main.claimSession?.(sessionId, parentFile, { writer: true }) : undefined;
				if (stemmed) expect(typeof releaseParent).toBe("function");
				expect(typeof worker.claimSession?.(agentId, key, { writer: true })).toBe("function");
				if (stemmed) await main.writeText(parentFile, header(sessionId));
				await main.writeText(key, original);
				expect(acceptEntries(worker, key, [spooled], agentHeader, { session: agentId, create: false })).toBe(true);
				const lapse = kind.startsWith("lapse");
				const claim = kind === "handoff" || kind.startsWith("lapse-take") || kind.startsWith("unstemmed-claimed");
				const hold = kind === "lapse-take-keep";
				const peer = await startPeer({
					dsn: db.dsn,
					mode: "leased",
					path: key,
					sessionId: agentId,
					claim,
					// A claim of a lapsed lease waits for it to expire; a live lease refuses a claim after this.
					waitMs: kind.startsWith("lapse-take") ? 15_000 : 1_500,
					fallback: kind === "handoff",
					release: kind === "lapse-take-release",
					hold,
					body: rewrite,
					expectedSize: Buffer.byteLength(original),
				});
				await thread.fault("hold-takeover-write");
				await closeClient(thread, main, worker);
				await thread.held("takeover-write");
				// The session's manager lets go; the takeover still holds the worker's claim.
				if (kind === "handoff") releaseParent?.();
				let stalledMs: number | undefined;
				let peerOutcome: PeerOutcome;
				if (lapse) {
					const stall = await thread.stall(40_000);
					// Without a claim the peer writes only once this thread's lease row is expired on the database clock.
					if (!claim) await Bun.sleep(LEASE.expiryMs + 1_500);
					peerOutcome = await peer.go();
					stalledMs = await stall.end();
				} else peerOutcome = await peer.go();
				await thread.fault("release-takeover-write");
				await thread.held("takeover-write-settled");
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const after = await stored(main, key);
				if (hold) await peer.end();
				report(`leased-${kind}`, adapter, { peer: peerOutcome, stalledMs, exit: exit.spool, after });
				// The schedule the case is about.
				expect(peerOutcome).toMatchObject(LEASED_PEER[kind]);
				// The one transcript the takeover adopted: the outcome the exit counted for it.
				const counted = Object.entries(exit.spool).filter(([name, count]) => name !== "heldPaths" && count === 1);
				const takeover = counted[0]?.[0];
				expect({
					rewriteKept: after.startsWith(rewrite),
					madeBack: after.includes(made.line),
					entryWritten: after.includes(spooled.line),
					takeover,
				}).toEqual(LEASED_FINAL[kind]);
			}, 90_000);
		}
	});
}
