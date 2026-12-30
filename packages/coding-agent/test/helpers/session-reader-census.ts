import { spyOn } from "bun:test";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import * as sessionArchive from "@oh-my-pi/pi-coding-agent/session/session-archive";
import {
	observeSessionRead,
	SESSION_READ_OBSERVER,
	type SessionReadObserver,
	type SessionReadPoint,
} from "@oh-my-pi/pi-coding-agent/session/session-reader-census";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as entryPatches from "@oh-my-pi/pi-utils/entry-patches";

const CODING_AGENT = "packages/coding-agent/";
const LOADER = `${CODING_AGENT}src/session/session-loader.ts`;
const PATCH_WRAPPER = `${CODING_AGENT}src/session/entry-patches.ts`;
// `applySessionRecords`: replays a caller's prune and patch records in journal order, reading no journal itself.
const RECORD_REPLAY = `${CODING_AGENT}src/session/tool-result-prunes.ts`;
const WITHHELD = `${CODING_AGENT}src/session/withheld.ts`;
const PATCH_UTILITY = "packages/utils/src/entry-patches.ts";
const READER_PROJECTION = "packages/utils/src/session-reader-projection.ts";

const STORAGE_READS = [
	"readText",
	"readTextSync",
	"readTextRangeSync",
	"readTextFrom",
	"readTextSlices",
	"readStoredSlices",
	"scanLines",
	"readChunks",
	"readBytesRange",
] as const satisfies readonly SessionReadPoint[];

const PLUMBING = new Set([
	`${CODING_AGENT}src/session/session-storage.ts`,
	`${CODING_AGENT}src/session/indexed-session-storage.ts`,
	`${CODING_AGENT}src/session/session-archive.ts`,
	`${CODING_AGENT}src/session/session-reader-census.ts`,
	`${CODING_AGENT}test/helpers/session-reader-census.ts`,
	PATCH_WRAPPER,
	RECORD_REPLAY,
	PATCH_UTILITY,
	READER_PROJECTION,
	"packages/utils/src/session-reader-census.ts",
	WITHHELD,
]);

const PROJECTED_READERS = new Set([
	LOADER, // Only loadSessionMessagesReadOnly. The other loader functions pass through raw entries.
	`${CODING_AGENT}src/activity/index.ts`,
	`${CODING_AGENT}src/cli/anonymize-cli.ts`,
	`${CODING_AGENT}src/collab/host.ts`,
	`${CODING_AGENT}src/export/html/index.ts`,
	`${CODING_AGENT}src/internal-urls/agent-protocol.ts`,
	`${CODING_AGENT}src/internal-urls/history-protocol.ts`,
	`${CODING_AGENT}src/modes/agent-hub-runtime.ts`,
	`${CODING_AGENT}src/modes/rpc/rpc-client.ts`,
	`${CODING_AGENT}src/modes/rpc/rpc-subagents.ts`,
	`${CODING_AGENT}src/memories/index.ts`,
	`${CODING_AGENT}src/registry/persisted-agents.ts`,
	`${CODING_AGENT}src/session/session-listing.ts`,
	`${CODING_AGENT}src/session/sub-sessions.ts`,
	`${CODING_AGENT}src/task/restore-transcripts.ts`,
	"packages/stats/src/parser.ts",
	"packages/stats/src/trace.ts",
]);

const MANAGER = `${CODING_AGENT}src/session/session-manager.ts`;
const GC_STRIP = `${CODING_AGENT}src/cli/gc-strip.ts`;
const FORK_MERGE = `${CODING_AGENT}src/session/fork-merge.ts`;
const STORAGE_READERS = new Set([
	MANAGER,
	GC_STRIP,
	`${CODING_AGENT}src/cli/gc-cli.ts`,
	`${CODING_AGENT}src/session/session-transcript-tree.ts`,
	`${CODING_AGENT}src/registry/persisted-agent-prefix.ts`, // Feeds raw chunks to the roster decoder.
]);
// The collaboration replica's patch caller only reads projected manager targets and skips withheld ids.
const PATCH_CALLERS = new Set([MANAGER, GC_STRIP, FORK_MERGE, `${CODING_AGENT}src/collab/guest.ts`]);

interface StackFrame {
	module: string;
	callee: string;
}

function stackFrames(): StackFrame[] {
	const frames: StackFrame[] = [];
	const stack = new Error().stack?.replaceAll("\\", "/") ?? "";
	for (const line of stack.split("\n")) {
		const match = /(?:^|\/)((?:packages\/[^/]+\/(?:src|test|scripts)\/|scripts\/)[^():\n]+):\d+:\d+\)?$/.exec(line);
		if (match) frames.push({ module: match[1]!, callee: line.slice(0, match.index) });
	}
	return frames;
}

function callSite(frames: readonly StackFrame[]): StackFrame | undefined {
	return frames.find(frame => {
		if (PLUMBING.has(frame.module)) return false;
		return frame.module !== LOADER || /\bloadSessionMessagesReadOnly\b/.test(frame.callee);
	});
}

export interface SessionReaderObservation {
	point: SessionReadPoint;
	module?: string;
	file?: string;
	classification?: "projected" | "storage-only" | "unclassified";
	patchCaller?: "projection" | "wrapper" | "direct";
}

type CensusKind = "reads" | "patches";

export const UNKNOWN_READER = "UNKNOWN: no session journal reader was observed";
export const UNKNOWN_PATCH_CALLER = "UNKNOWN: no applyEntryPatches caller was observed";

/** The points where a journal's patch records can be applied: the patch functions and the journal-order replay. */
const PATCH_POINTS = new Set<SessionReadPoint>([
	"applyEntryPatches",
	"applyEntryPatchesWrapper",
	"applyRecordsInJournalOrder",
]);

export function censusViolations(events: readonly SessionReaderObservation[], kind: CensusKind): string[] {
	const observed = events.filter(event => {
		if (!event.module) return false;
		const patch = PATCH_POINTS.has(event.point);
		if (kind === "patches") return patch;
		return !patch && event.point !== "applyRecordsForReader";
	});
	if (observed.length === 0) return [kind === "reads" ? UNKNOWN_READER : UNKNOWN_PATCH_CALLER];
	const violations = new Set<string>();
	for (const event of observed) {
		if (kind === "reads" && event.classification === "unclassified") {
			violations.add(`Unclassified journal reader ${event.module} at ${event.point}`);
		}
		if (kind === "patches" && event.patchCaller !== "projection" && !PATCH_CALLERS.has(event.module!)) {
			violations.add(`Unclassified applyEntryPatches caller (${event.patchCaller} ${event.module})`);
		}
	}
	return [...violations].sort();
}

function observeStorageMethod(scope: DisposableStack, target: object, point: (typeof STORAGE_READS)[number]): void {
	const original = Object.getOwnPropertyDescriptor(target, point);
	if (typeof original?.value !== "function") return;
	Object.defineProperty(target, point, {
		...original,
		value(this: unknown, file: string, ...args: unknown[]): unknown {
			observeSessionRead(point, file);
			return Reflect.apply(original.value, this, [file, ...args]);
		},
	});
	scope.defer(() => Object.defineProperty(target, point, original));
}

interface SessionReaderCensus extends Disposable {
	readonly events: SessionReaderObservation[];
	violations(kind: CensusKind): string[];
}

/** Install only for the lifetime of a test or opt-in regression run. */
export function startSessionReaderCensus(options: { includeTests?: boolean } = {}): SessionReaderCensus {
	using scope = new DisposableStack();
	const events = new Map<string, SessionReaderObservation>();
	const realm: typeof globalThis & { [SESSION_READ_OBSERVER]?: SessionReadObserver } = globalThis;
	const previous = realm[SESSION_READ_OBSERVER];
	const observer: SessionReadObserver = (point, file) => {
		if (file !== undefined && !/\.jsonl(?:\.gz)?$/.test(file)) return;
		const frames = stackFrames();
		const caller = callSite(frames);
		const module = caller?.module;
		if (module && !options.includeTests && /^packages\/[^/]+\/test\//.test(module)) return;
		const event: SessionReaderObservation = { point, file, module };
		if (module) {
			event.classification = STORAGE_READERS.has(module)
				? "storage-only"
				: PROJECTED_READERS.has(module)
					? "projected"
					: "unclassified";
		}
		if (PATCH_POINTS.has(point)) {
			const route = caller ? frames.slice(0, frames.indexOf(caller)) : frames;
			const projected = route.some(
				frame =>
					(frame.module === WITHHELD || frame.module === READER_PROJECTION) &&
					/\bapplyRecordsForReader\b/.test(frame.callee),
			);
			const wrapped =
				point === "applyEntryPatchesWrapper" ||
				route.some(frame => frame.module === PATCH_WRAPPER || frame.module === RECORD_REPLAY);
			event.patchCaller = projected ? "projection" : wrapped ? "wrapper" : "direct";
		}
		events.set(JSON.stringify(event), event);
	};
	realm[SESSION_READ_OBSERVER] = observer;
	scope.defer(() => {
		if (previous) realm[SESSION_READ_OBSERVER] = previous;
		else delete realm[SESSION_READ_OBSERVER];
	});

	for (const storage of [FileSessionStorage, MemorySessionStorage, IndexedSessionStorage]) {
		for (const point of STORAGE_READS) observeStorageMethod(scope, storage.prototype, point);
	}

	const inflateArchivedBytes = sessionArchive.inflateArchivedBytes;
	const gzipSpy = spyOn(sessionArchive, "inflateArchivedBytes").mockImplementation(file => {
		observeSessionRead("inflateArchivedBytes", file);
		return inflateArchivedBytes(file);
	});
	scope.defer(() => gzipSpy.mockRestore());
	const applyEntryPatches = entryPatches.applyEntryPatches;
	const patchSpy = spyOn(entryPatches, "applyEntryPatches").mockImplementation((entries, options) => {
		observeSessionRead("applyEntryPatches");
		return applyEntryPatches(entries, options);
	});
	scope.defer(() => patchSpy.mockRestore());

	const installed = scope.move();
	return {
		get events() {
			return [...events.values()];
		},
		violations: kind => censusViolations([...events.values()], kind),
		[Symbol.dispose]: () => installed.dispose(),
	};
}

/** Check reader output after decoding its transport, with a unique sentinel per withheld fixture. */
export function assertNoRawReaderPayload(surface: string, output: unknown, forbidden: readonly string[]): void {
	const text = typeof output === "string" ? output : JSON.stringify(output);
	if (!text || forbidden.length === 0) throw new Error(`UNKNOWN: no output or withheld sentinel for ${surface}`);
	for (const sentinel of forbidden) {
		if (text.includes(sentinel)) throw new Error(`${surface} emitted a withheld payload`);
	}
}
