/**
 * Session-scoped native edit state: full-file snapshots that mint hashline
 * tags (recorded by `read`/`search`/`write`), `CUT`/`PUT` clipboard
 * registers, and the byte-identical no-op loop guard. One store per
 * {@link ToolSession}; every {@link EditSession} the edit tool opens shares it.
 */
import { EditStore } from "@oh-my-pi/pi-natives";

/** Owner of the lazily created per-session store. */
export interface EditStoreOwner {
	editStore?: EditStore;
}

/** Stores created while a {@link trackEditStores} hold is open, for {@link estimateEditStoreBytes}; a closed store reports zero. */
const trackedStores = new Set<WeakRef<EditStore>>();
let trackers = 0;

/** The session's store, created on first use. */
export function getEditStore(session: EditStoreOwner): EditStore {
	if (!session.editStore) {
		session.editStore = new EditStore();
		if (trackers > 0) trackedStores.add(new WeakRef(session.editStore));
	}
	return session.editStore;
}

/** Closed, so it keeps nothing: {@link editStoreForCall}'s store for a call whose signal aborted. */
let abortedCallStore: EditStore | undefined;

/**
 * The store a tool call records what it read in: the session's while the call's signal is live, else a closed
 * store that keeps nothing. A cancelled run or a passed deadline aborts the call's signal, and the loop drops
 * what the call returns after that; its reads stay out of the session's store too, which the finished run
 * may already have emptied. Look the store up at the moment of recording, after the call's last await.
 */
export function editStoreForCall(session: EditStoreOwner, signal: AbortSignal | undefined): EditStore {
	if (!signal?.aborted) return getEditStore(session);
	if (!abortedCallStore) {
		abortedCallStore = new EditStore();
		abortedCallStore.close();
	}
	return abortedCallStore;
}

/**
 * Count the stores sessions create from now on (the memory sampler) until the returned release runs. Each release
 * counts once; the last open hold's release forgets every tracked store.
 */
export function trackEditStores(): () => void {
	trackers++;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		trackers--;
		if (trackers === 0) trackedStores.clear();
	};
}

/** Bytes the tracked read-snapshot stores retain, as each native store counts them; 0 while no hold is open. */
export function estimateEditStoreBytes(): number {
	let total = 0;
	for (const ref of trackedStores) {
		const store = ref.deref();
		if (store) total += store.retainedBytes();
		else trackedStores.delete(ref);
	}
	return total;
}

const SEEN_ROW_PREFIX = /^[ *]?(\d+)(?:-(\d+))?:/;

/**
 * Seen-line entry that no edit can anchor (lines are 1-based). An empty seen set
 * means unrestricted provenance (a `write` tag), so a display whose every row was
 * column-cut records this instead: provenance present, no source line fully shown.
 */
const NO_FULL_LINE = 0;

/** Record numbered output without treating column-cut rows as complete source lines. */
export function recordFullySeenRows(
	store: EditStore,
	path: string,
	tag: string,
	body: string,
	cutLines?: ReadonlySet<number>,
): void {
	if (!cutLines?.size) {
		store.recordSeenLinesFromBody(path, tag, body);
		return;
	}
	store.recordSeenLines(path, tag, [NO_FULL_LINE]);
	const completeRows = body
		.split("\n")
		.filter(row => {
			const prefix = SEEN_ROW_PREFIX.exec(row);
			return !prefix || (!cutLines.has(Number(prefix[1])) && (!prefix[2] || !cutLines.has(Number(prefix[2]))));
		})
		.join("\n");
	store.recordSeenLinesFromBody(path, tag, completeRows);
}
