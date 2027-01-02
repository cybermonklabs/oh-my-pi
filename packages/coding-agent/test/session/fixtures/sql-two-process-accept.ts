/**
 * Hand the entries a worker's manager made to the storage thread, as the manager does on the client it has: through
 * a writer handle (`attachWriter`, then the handle's `accept`) where the client offers one, else through the client's
 * spool (`spoolAccept`). The rows of `../sql-two-process-witness.test.ts` and `./sql-two-process-peer.ts` run on
 * either form.
 */
import type { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";

/** One line a manager made, as the thread takes it. */
export interface AcceptedEntry {
	readonly id: string;
	readonly parentId: string | null;
	readonly line: string;
}

/** How the manager is attached: the session its header names, and whether it makes the transcript. */
export interface AcceptAttach {
	readonly session: string;
	readonly create: boolean;
}

type Accept = (
	path: string,
	entries: readonly AcceptedEntry[],
	prefix: string | undefined,
	materialize: boolean,
) => boolean;

/** The two forms of a worker's client; each client has one of them. */
interface WorkerClient {
	readonly attachWriter?: (path: string, attach: AcceptAttach) => { accept: Accept };
	readonly spoolAccept?: Accept;
}

/** Whether the thread kept `entries` of `path` (with `prefix`, the header the manager sends with its first entry). */
export function acceptEntries(
	storage: RemoteSessionStorage,
	path: string,
	entries: readonly AcceptedEntry[],
	prefix: string | undefined,
	attach: AcceptAttach,
): boolean | undefined {
	// Each client type declares only its own form, so neither member would compile against the other one's type.
	const client = storage as unknown as WorkerClient;
	if (client.attachWriter) return client.attachWriter(path, attach).accept(path, entries, prefix, true);
	return client.spoolAccept?.(path, entries, prefix, true);
}
