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
 *
 * The outcome holds what this process's store reads at `path` after the step (`stored`, or `absent`) and, for
 * `takeover`, the takeover's outcome counts (`spool`).
 *
 * Used by `../sql-two-process-witness.test.ts`.
 */
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { copyTranscript } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { StorageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import type { SpoolEntry } from "@oh-my-pi/pi-coding-agent/session/storage-thread-spool";

interface PeerSpec {
	readonly dsn: string;
	readonly mode: "takeover" | "copy" | "rewrite";
	readonly path: string;
	readonly prefix?: string;
	readonly entries?: SpoolEntry[];
	readonly source?: string;
	readonly copyFrom?: string;
	readonly sourceText?: string;
	readonly body?: string;
	readonly expectedSize?: number;
}

const spec = JSON.parse(process.env.TWO_PROCESS_SPEC ?? "{}") as PeerSpec;

/** Resolves with the next line of standard input that equals `want`. */
async function line(want: string): Promise<void> {
	const reader = Bun.stdin.stream().getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) throw new Error(`standard input ended before the line ${want}`);
			buffered += decoder.decode(value, { stream: true });
			for (let end = buffered.indexOf("\n"); end !== -1; end = buffered.indexOf("\n")) {
				const got = buffered.slice(0, end).trim();
				buffered = buffered.slice(end + 1);
				if (got === want) return;
			}
		}
	} finally {
		reader.releaseLock();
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
		outcome.accepted = worker.spoolAccept?.(spec.path, spec.entries ?? [], spec.prefix, true);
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
	}
	outcome.stored = await readStored(storage, spec.path);
	process.stdout.write(`PEER-OUTCOME ${JSON.stringify(outcome)}\n`);
	await host.shutdown();
}

try {
	await main();
	process.exit(0);
} catch (err) {
	process.stdout.write(`PEER-ERROR ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
	process.exit(1);
}
