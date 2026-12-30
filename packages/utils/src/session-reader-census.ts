export const SESSION_READ_OBSERVER = Symbol.for("omp.session-reader-census");

export type SessionReadPoint =
	| "readText"
	| "readTextSync"
	| "readTextRangeSync"
	| "readTextFrom"
	| "readTextSlices"
	| "readStoredSlices"
	| "scanLines"
	| "readChunks"
	| "readBytesRange"
	| "readRawFile"
	| "readTextRefreshing"
	| "readChunksRefreshing"
	| "readTextRefreshingCapped"
	| "loadSessionFile"
	| "loadEntriesFromFileStream"
	| "visitEntriesFromFileStream"
	| "inflateArchivedBytes"
	| "applyEntryPatches"
	| "applyEntryPatchesWrapper"
	| "applyRecordsForReader"
	| "applyRecordsInJournalOrder";

export type SessionReadObserver = (point: SessionReadPoint, file?: string) => void;

type SessionReadRealm = typeof globalThis & { [SESSION_READ_OBSERVER]?: SessionReadObserver };

type NonFileObservation =
	| "applyEntryPatches"
	| "applyEntryPatchesWrapper"
	| "applyRecordsForReader"
	| "applyRecordsInJournalOrder";

/** Only the reader census installs an observer. No stack is captured in normal operation. */
export function observeSessionRead(point: NonFileObservation): void;
export function observeSessionRead(point: Exclude<SessionReadPoint, NonFileObservation>, file: string): void;
export function observeSessionRead(point: SessionReadPoint, file?: string): void {
	(globalThis as SessionReadRealm)[SESSION_READ_OBSERVER]?.(point, file);
}
