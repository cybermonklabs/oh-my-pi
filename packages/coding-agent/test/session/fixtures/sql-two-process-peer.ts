/**
 * A second omp process on the same SQL database as the row: it opens a session storage thread of its own, as the CLI
 * does on PostgreSQL or MySQL/MariaDB (`StorageThreadHost.start`), and writes one transcript key the row names, by one
 * of the code paths another omp process takes. The row steps it over its standard input and output:
 * it prints `PEER-READY` once its first step is done, runs its second step when it reads the line `go`, prints
 * `PEER-OUTCOME <json>` and ends 0. A failure prints `PEER-ERROR <message>` and ends 1.
 *
 * `TWO_PROCESS_SPEC` is a JSON object with `dsn`, `mode` and the mode's fields:
 * - `takeover`: a worker client of this process's thread spools `entries` at `path`, with `prefix` as the header the
 *   manager sent with its first entry, and no read of the store shows them. At `go` the worker ends, and this
 *   thread's takeover writes its spooled entries (`storage-thread-spool.ts`, `ClientSpool.settle`): where the store
 *   holds no file at `path`, it makes the file from `prefix` and the entries.
 * - `copy`: first, the transcript at `copyFrom` is copied to `source` (`copyTranscript`, as a fork or a move-off
 *   copies a session's subagent transcripts), or `sourceText` is written there. At `go`, once a read shows no file at
 *   `path`, `source` is copied to `path`, as `copyTranscriptTree` copies a transcript to a key it finds free.
 * - `rewrite`: at `go`, a whole body `body` is written at `path`, fenced on the stored size `expectedSize`, as a
 *   manager's whole rewrite of its session is (`writeTextAtomic`).
 * - `leased`: the thread is `./sql-two-process-lease-host.ts`'s (the lease timings of `./sql-two-process-lease.ts`,
 *   the same as the row's). At `go`, with `claim`, the session of `path` is claimed first as a manager that opens
 *   it claims it (`acquireSessionClaim(sessionId, path, { waitMs, writer: true })`, which waits up to `waitMs` for
 *   another holder's lease to go or expire); then `body` is written as in `rewrite`, under the claim when it was
 *   taken, and without any claim when `claim` is false or `fallback` is set. With `release` the claim is given up
 *   (the exit's drain and release) before the outcome; with `hold` the process keeps it until it reads the line
 *   `end` after the outcome.
 * - `delete`: at `go`, the session at `path` is deleted as another omp process's manager deletes one it does not hold
 *   (`deleteSessionWithArtifacts`, which takes the keys under the session's directory with it).
 *
 * The outcome holds what this process's store reads at `path` after the step (`stored`, or `absent`), for
 * `takeover` the takeover's outcome counts (`spool`), and for `leased` whether the claim was taken (`claimed`),
 * whether the write landed (`written`) and the name of the error that refused it (`writeError`), and for `delete`
 * whether the delete answered (`deleted`) and the message it failed with (`deleteError`).
 *
 * Used by `../sql-two-process-witness.test.ts`.
 */
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { copyTranscript } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { StorageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import { type AcceptedEntry, acceptEntries } from "./sql-two-process-accept";
import { startLeaseThread } from "./sql-two-process-lease-host";

interface PeerSpec {
	readonly dsn: string;
	readonly mode: "takeover" | "copy" | "rewrite" | "leased" | "delete";
	readonly path: string;
	readonly prefix?: string;
	readonly entries?: AcceptedEntry[];
	readonly source?: string;
	readonly copyFrom?: string;
	readonly sourceText?: string;
	readonly body?: string;
	readonly expectedSize?: number;
	readonly sessionId?: string;
	readonly claim?: boolean;
	readonly waitMs?: number;
	readonly fallback?: boolean;
	readonly release?: boolean;
	readonly hold?: boolean;
}

const spec = JSON.parse(process.env.TWO_PROCESS_SPEC ?? "{}") as PeerSpec;

/** Standard input, read by one reader for the whole process, and what it read past the last line taken. */
const stdin = { reader: Bun.stdin.stream().getReader(), decoder: new TextDecoder(), buffered: "" };

/** Resolves with the next line of standard input that equals `want`. */
async function line(want: string): Promise<void> {
	for (;;) {
		for (let end = stdin.buffered.indexOf("\n"); end !== -1; end = stdin.buffered.indexOf("\n")) {
			const got = stdin.buffered.slice(0, end).trim();
			stdin.buffered = stdin.buffered.slice(end + 1);
			if (got === want) return;
		}
		const { done, value } = await stdin.reader.read();
		if (done) throw new Error(`standard input ended before the line ${want}`);
		stdin.buffered += stdin.decoder.decode(value, { stream: true });
	}
}

async function readStored(storage: RemoteSessionStorage, path: string): Promise<string> {
	await storage.refresh?.({ paths: [path] });
	return storage.readText(path).then(
		text => text,
		(error: Error) => (error.message.includes("ENOENT") ? "absent" : `read failed: ${error.message}`),
	);
}

async function main(): Promise<void> {
	const host = await StorageThreadHost.start({
		dsn: spec.dsn,
		poolMax: 2,
		idleTimeoutSeconds: 20,
		createTable: true,
		openOnFirstUse: false,
		source: "OMP_SESSION_SQL_DSN_FILE",
		dsnFile: "the row's own database",
	});
	const storage = host.main;
	const outcome: Record<string, unknown> = {};
	let worker: RemoteSessionStorage | undefined;
	if (spec.mode === "takeover") {
		const { ends } = host.clientEnds("peer-worker");
		worker = new RemoteSessionStorage(ends, host.capabilities, { spool: true, onSyncFailure: err => err });
		// The worker's manager makes the transcript from its header (a lazy create of the session that header names).
		const head: unknown = JSON.parse((spec.prefix ?? "").split("\n")[0] || "{}");
		const session = head && typeof head === "object" && "id" in head ? String(head.id) : "";
		outcome.accepted = acceptEntries(worker, spec.path, spec.entries ?? [], spec.prefix, { session, create: true });
	} else if (spec.mode === "copy") {
		const source = spec.source ?? "";
		if (spec.copyFrom !== undefined) {
			await storage.refresh?.({ paths: [spec.copyFrom, source] });
			outcome.sourceCopied = await copyTranscript(storage, spec.copyFrom, source);
		} else await storage.writeText(source, spec.sourceText ?? "");
	}
	process.stdout.write("PEER-READY\n");
	await line("go");
	if (spec.mode === "takeover" && worker) {
		worker.close("the peer's worker ended");
		host.clientClosed("peer-worker");
		const exit = await storage.drainAndRelease(4_000);
		outcome.spool = exit.spool;
	} else if (spec.mode === "copy") {
		const source = spec.source ?? "";
		// As `copyTranscriptTree` does: read what the shared store holds now, and copy only to a free key.
		await storage.refresh?.({ paths: [source, spec.path] });
		outcome.free = !(await storage.exists(spec.path));
		outcome.copied = outcome.free ? await copyTranscript(storage, source, spec.path) : false;
	} else if (spec.mode === "rewrite") {
		await storage.refresh?.({ paths: [spec.path] });
		await storage.writeTextAtomic(spec.path, spec.body ?? "", { expectedSize: spec.expectedSize });
		outcome.written = true;
	} else if (spec.mode === "delete") {
		await storage.refresh?.({ paths: [spec.path] });
		try {
			await storage.deleteSessionWithArtifacts(spec.path);
			outcome.deleted = true;
		} catch (err) {
			outcome.deleted = false;
			outcome.deleteError = err instanceof Error ? err.message.slice(0, 300) : String(err);
		}
	}
	outcome.stored = await readStored(storage, spec.path);
	process.stdout.write(`PEER-OUTCOME ${JSON.stringify(outcome)}\n`);
	await host.shutdown();
}

/** The `leased` mode (see the module doc). */
async function leased(): Promise<void> {
	const thread = await startLeaseThread(spec.dsn);
	const { ends } = thread.clientEnds("peer-main");
	const storage = new RemoteSessionStorage(ends, thread.capabilities, { onSyncFailure: err => err });
	const outcome: Record<string, unknown> = {};
	process.stdout.write("PEER-READY\n");
	await line("go");
	let release: (() => void) | null = null;
	if (spec.claim) {
		release =
			(await storage.acquireSessionClaim?.(spec.sessionId ?? "", spec.path, {
				waitMs: spec.waitMs,
				writer: true,
			})) ?? null;
		outcome.claimed = release !== null;
	}
	if (!spec.claim || release || spec.fallback) {
		try {
			await storage.refresh?.({ paths: [spec.path] });
			await storage.writeTextAtomic(spec.path, spec.body ?? "", { expectedSize: spec.expectedSize });
			outcome.written = true;
		} catch (err) {
			outcome.written = false;
			outcome.writeError = err instanceof Error ? err.name : String(err);
			outcome.writeMessage = err instanceof Error ? err.message.slice(0, 300) : undefined;
		}
	}
	outcome.stored = await readStored(storage, spec.path);
	let released = false;
	if (release && spec.release) {
		release();
		const exit = await storage.drainAndRelease(4_000);
		outcome.released = exit.released;
		released = true;
	}
	process.stdout.write(`PEER-OUTCOME ${JSON.stringify(outcome)}\n`);
	if (spec.hold) await line("end");
	if (!released) {
		release?.();
		await storage.drainAndRelease(4_000);
	}
	thread.terminate();
}

try {
	await (spec.mode === "leased" ? leased() : main());
	process.exit(0);
} catch (err) {
	process.stdout.write(`PEER-ERROR ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
	process.exit(1);
}
