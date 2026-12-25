import type { Model } from "@oh-my-pi/pi-ai";
import type { CompactionMethod } from "../../../src/session/compaction-methods";
import type { SessionEntry } from "../../../src/session/session-entries";
import type { AnySessionReducer } from "../../../src/session/session-reducers";
import type { ReplaySwitchControl } from "./controls";

export type ReplayWay = "partial" | "full";
export type ReplayPhase = "startup" | "open" | "state" | "turn" | "retain" | "compaction" | "shutdown";

export interface ByteRange {
	start: number;
	bytes: number;
}

export interface ReplayLine extends ByteRange {
	id: string;
	index: number;
	digest: string;
}

export type HeldPosition =
	| { kind: "entry"; id: string; line: ReplayLine }
	| { kind: "start" }
	| { kind: "unknown"; recordId: string; namedId: string; role: "marker" | "pending" }
	| { kind: "none" };

export interface PositionSnapshot {
	position: HeldPosition;
	rawPosition: { kind: "entry"; id: string } | { kind: "start" } | { kind: "none" };
	markerId: string | null;
	pendingId: string | null;
	unfinishedId: string | null;
	latestRecord?: { id: string; namedId: string; held: boolean; role: "marker" | "pending" };
	markerUnknown?: boolean;
	pendingUnknown?: boolean;
	newestCountedPendingId?: string | null;
}

export interface ReplayPositionReader {
	step(entry: SessionEntry, line: ReplayLine): void;
	snapshot(scope: string): PositionSnapshot;
}

export interface ReplayPartLayout {
	version: 1;
	parts: { path: string; start: number; bytes: number; digest: string; source: "session-content" | "part" }[];
}

export interface ReplayOperationSnapshot {
	state: unknown;
	appendEpoch?: string | number;
	purpose?: "lookup-header" | "lease-header" | "open-header" | "open-walk" | "hindsight" | "other";
}

export interface ReplayRole {
	role: string;
	issue: string | null;
	tree: string | null;
	project: string;
	controller: boolean;
}

export interface ReplayStop {
	k: number;
	compactionId: string;
	entryIndex: number;
	end: number;
	cut: ReplayLine;
	compaction: ReplayLine;
	at: number;
	resumeAt: number;
	cooldownMovedFrom: number | null;
	eligible: boolean;
	exclusion: "patch-before-cut" | "prune-before-cut" | "tail-window" | null;
	walk: ByteRange[];
	position: PositionSnapshot;
	cards: number;
	comparison: boolean;
	selectionReasons: string[];
	model: Model;
	/** The newest assistant message on the compaction's branch before it (the model that served the turn) and the descriptor `model` is. */
	modelSource: { entryId: string; index: number; selector: string; descriptorSha256: string };
	role: ReplayRole;
	recordBytes: number;
	idSetBytes: number;
	cardTimesBytes: number;
}

/**
 * Product discovery the replay turns off or answers, applied the same way to both processes of every
 * stop: `disabledProviders` joins the earlier settings layers' list in the last settings layer, `env` reaches the
 * child, and `modelsDevCatalogs` holds, per recorded model (`provider/id`), the sha256 of the
 * models.dev catalog bytes the model stand-in serves to that provider's own discovery. `reason` is
 * the decision that set it.
 */
export interface ReplayOverlay {
	disabledProviders: string[];
	/**
	 * The product's implicit keyless local discovery providers (`ModelRegistry.getDiscoverableProviders()` of an
	 * isolated registry with no models.yml and no disabled providers), disabled here except the recorded models' providers.
	 */
	localDiscoveryProviders: string[];
	env: { PI_AI_CODEX_CLIENT_VERSION: string };
	modelsDevCatalogs: Record<string, string>;
	reason: string;
}

export interface ReplayManifest {
	version: 1;
	purpose: "smoke" | "acceptance";
	smokeStage?: "process" | "compaction";
	runDir: string;
	source: { path: string; bytes: number; entries: number; sha256: string };
	work: { path: string; bytes: number; sha256: string };
	linesFile: string;
	sessionId: string;
	scope: string;
	reducersDigest: string;
	carryRulesDigest: string;
	settingsFile: string;
	roleSettingsFile: string;
	pluginEntries: string[];
	recallAnswerFile: string;
	recallAnswerDigest: string;
	/**
	 * The routed models.yml every child gets as its own: the recorded declaration with every provider sent to the model
	 * stand-in, which the build checked resolves each recorded selector to its descriptor (models-routing.ts).
	 */
	modelsConfigFile: string;
	/** The sha256 of `modelsConfigFile`'s bytes, which a child's copy must match. */
	modelsConfigDigest: string;
	stops: ReplayStop[];
	comparisonStops: number[];
	/** The entry indexes of the session's recorded user messages, in order, from which the stop choice picks the longest gap (stop-selection.ts). */
	userEntryIndexes: number[];
	exactRefusals: Record<string, number>;
	markerBytes: number;
	largestMarkerBytes: number;
	markerDecision: "not-needed" | "required" | "approved";
	/** Required on acceptance; the verdict refuses an acceptance manifest without it. */
	replayOverlay?: ReplayOverlay;
}

export interface ReplayIdentity {
	process: number;
	stop: number;
	way: ReplayWay;
}

export interface ReplayEventBase extends ReplayIdentity {
	order: number;
	phase: ReplayPhase;
	operation: number;
	parentOperation?: number;
	elapsedMs: number;
	rssBytes: number;
	appendEpoch?: string | number;
	/**
	 * Set on each event of a read the product's clock or digest guard started (`admitHistory`'s load, the history load
	 * or the whole read that answers a reducer read the guard refused, a reducer's whole read after its admission
	 * changed), and on each event beneath it: `clock` where the replay's clock is before the record's build time,
	 * `digest` otherwise.
	 */
	guard?: "clock" | "digest";
}

export interface OperationEvent extends ReplayEventBase {
	kind: "operation";
	point: "begin" | "end" | "error";
	name: string;
	reducer?: string;
	queryFile?: string;
	queryDigest?: string;
	reason?: string;
	errorId?: number;
	causeErrorId?: number;
	snapshotFile?: string;
	sessionId?: string;
	compactionId?: string;
	firstKeptEntryId?: string;
}

export interface OpenEvent extends ReplayEventBase {
	kind: "open";
	path: "partial" | "full";
	recordId: string | null;
	cutId: string | null;
	/**
	 * `record`: on the partial way, the open adopted the stop's record and began from its cut (a load that a fence, a
	 * hook or the guard started before the open returned follows as its own load events); on the full way, the
	 * reference open. `tail-rule`: the product read the session whole because its suffix windows reached half the
	 * session without the cut, or the session is under two first windows. `other`: any other refusal of the tail read.
	 */
	cause: "record" | "tail-rule" | "clock" | "digest" | "fence" | "hook" | "other";
	errorId?: number;
}

export interface ThrowEvent extends ReplayEventBase {
	kind: "throw";
	errorId: number;
	/** The reducer of the read that first threw this error: every throw of the error names it, a rethrow outside that read too. */
	reducer?: string;
	/** The module of the throw; for a `getEntry` fence, the function and module that called `getEntry`. */
	caller: string;
	/**
	 * On a `getEntry` fence: the id asked for, and where the export puts it: `absent` (no entry of the stop's prefix),
	 * `before-cut` (an entry before the stop's cut), `held` (an entry from the cut to the stop's end).
	 */
	entryId?: string;
	entryLocation?: "absent" | "before-cut" | "held";
	reason: string;
}

export interface LoadEvent extends ReplayEventBase {
	kind: "load";
	point: "begin" | "join" | "end" | "error";
	loadId: number;
	reason: string | null;
	errorId?: number;
	causeErrorId?: number;
}

export interface StorageEvent extends ReplayEventBase {
	kind: "storage";
	point: "begin" | "yield" | "end" | "error";
	readId: number;
	method: string;
	path: string;
	paths?: string[];
	requested: ByteRange | null;
	returned?: ByteRange;
	digest?: string;
	errorId?: number;
	claimId?: number;
	reason?: string;
	causeErrorId?: number;
	joinTag?: string;
	/**
	 * `"stored"` when the read asked for the stored view, or is a backend's own read: its head yields the bytes as the
	 * store holds them. Without it, the display view, where SQL storage lays the current title slot over the head.
	 */
	view?: "stored";
}

export interface DatabaseEvent extends ReplayEventBase {
	kind: "database";
	point: "statement" | "row" | "end" | "error";
	connection: number;
	execution: number;
	reservation: number;
	ordinal: number;
	joinTag: string | null;
	backendPid: number;
	readId?: number;
	sqlDigest: string;
	queryKind: string;
	path: string | null;
	row?: number;
	/** `blob`: a row of the blob table, whose content lies in no transcript range. */
	source?: "session-content" | "part" | "metadata" | "blob";
	partStart?: number;
	partStoredBytes?: number;
	bounds?: {
		offset?: number;
		end?: number;
		take?: number;
		prefix?: number;
		suffix?: number;
		next?: number;
		cut?: number;
		rowFrom?: number;
	};
	payloads?: {
		column: "content" | "cut" | "head" | "tail" | "bytes";
		range: ByteRange;
		digest: string;
		wireBytes: number;
	}[];
	/** On a blob-table row: the digest and byte count of the content it returned. */
	blob?: { digest: string; bytes: number };
	/**
	 * On a `statement` point: the child's `elapsedMs` clock when the observer handed the statement to the driver. The
	 * statement's events are posted only when its reply is handled, so this is the one record of when it was sent.
	 */
	sentMs?: number;
}

export interface ClaimEvent extends ReplayEventBase {
	kind: "claim";
	point: "acquire" | "heartbeat" | "before-read" | "after-read" | "release";
	claimId: number;
	confirmed: boolean;
	lost: boolean;
}

/** The model a request to the model stand-in was dispatched for, as the head's transport held it. */
export interface ReplayModelCaller {
	provider: string;
	model: string;
	api: string;
}

export interface RequestEvent extends ReplayEventBase {
	kind: "request";
	service: "hindsight" | "model" | "dispatch" | "listener" | "daemon";
	requestKind: string;
	requestId: number;
	bodyFile: string | null;
	bodyDigest: string;
	/** The bank configuration read the observer's probe operation sent, and no other request. */
	probe: boolean;
	turnOwned: boolean;
	point: "sent" | "received" | "answered" | "error";
	/** Whether the answer came from the process's own route rather than from a service over the network. */
	answeredInProcess?: boolean;
	/**
	 * Whether a connection opened: every answer over the network; for an in-process answer, a connection or lookup to
	 * the request's own address that the network guard saw after the request was sent.
	 */
	connectionOpened?: boolean;
	/** Set where the product's Hindsight client sent the request. */
	client?: "real-hindsight";
	/**
	 * On an `error` point: no stand-in answers the request's route (a Hindsight route the stand-in does not know, a
	 * model stand-in route it does not serve, a service's 404 for an unregistered route), so the process refused it.
	 */
	refused?: true;
	method?: string;
	/** SHA-256 of the bytes `targetFile` holds: the request's path with its query. */
	pathDigest?: string;
	targetFile?: string;
	/** On a request to the model stand-in: the model it was dispatched for, where the head's transport sent it. */
	dispatched?: ReplayModelCaller;
	/** Set on a request the skill-description compressor sent in the background; such a request is never turn-owned. */
	startedBy?: "skill-description";
}

export interface WriteEvent extends ReplayEventBase {
	kind: "write";
	point: "entry" | "mint" | "title-slot";
	entryFile?: string;
	entryId?: string;
	entryType?: string;
	mintedId?: string;
	firstWriteOrder?: number;
	scopeDigest?: string;
	turnOwned?: boolean;
	stored?: ReplayLine;
	partLayoutFile?: string;
	/**
	 * On "title-slot": the bytes the product rewrote in place at the head of the session at `path`, once
	 * durable (the file write landed, the SQL commit confirmed), and the confined file holding them. No
	 * append covers them: file storage overwrites its slot line, SQL storage lays them over its stored head on read.
	 */
	titleSlot?: ByteRange & { path: string; digest: string; file: string };
}

/** Entry recording precedes a batched store's durable write, so build interleaving uses this event, not `WriteEvent`. */
export interface EntryRecordedEvent extends ReplayEventBase {
	kind: "entry-recorded";
	sessionId: string;
	entryId: string;
	entryType: string;
	operationName: string;
}

export interface ReaderEvent extends ReplayEventBase {
	kind: "reader";
	reader: string;
	point: "begin" | "end" | "error";
	queryFile?: string;
	answerFile?: string;
	errorId?: number;
}

export interface StatusEvent extends ReplayEventBase {
	kind: "status";
	name:
		| "startup-complete"
		| "get-state"
		| "hindsight-ready"
		| "retain-idle"
		| "retain-failed"
		| "scope"
		| "settings"
		| "hindsight-settings"
		| "project-label"
		| "network-refused"
		| "spawn"
		| "stream-mismatch"
		| "capability-probe"
		| "process-end"
		| "recall-reuse"
		| "turn-complete"
		| "listener-hold-expired"
		| "entry-id-collision"
		| "compaction-attempt-unrecorded"
		| "compaction-final-section-callback"
		/**
		 * A statement that failed in the client before it reached the server, with the client's closed-connection error
		 * or the FATAL with which PostgreSQL ended the connection (25P03, 57P01): no wire receipt names it. `detail` is
		 * its `<reservation>-<ordinal>`, `digest` its SQL's.
		 */
		| "sql-unsent";
	ok: boolean;
	count?: number;
	digest?: string;
	file?: string;
	readId?: number;
	errorId?: number;
	detail?: string;
	settings?: { mode: "append"; retainEveryTurns: number; overlapTurns: number; scopeDigest: string };
	reused?: boolean;
	/** On `sql-unsent`: the child's `elapsedMs` clock when the observer handed the statement to the driver. */
	sentMs?: number;
}

export interface CompactionEvent extends ReplayEventBase {
	kind: "compaction";
	point: "threshold" | "begin" | "written" | "end";
	trigger: "threshold";
	method: string;
	entryFile?: string;
	recordFile?: string;
	fullFoldRecordFile?: string;
	usage?: number;
	modelFile?: string;
	settingsFile?: string;
	buildAt?: number;
	threshold?: number;
	grace?: number;
	exception?:
		| "unreadable-native"
		| "before-compact-handler"
		| "reducer-refusal"
		| "shake-rewrite"
		| "dead-end-rewrite"
		| "native-replay-through";
	exceptionEvidenceFile?: string;
}

export type ReplayEvent =
	| OperationEvent
	| OpenEvent
	| ThrowEvent
	| LoadEvent
	| StorageEvent
	| DatabaseEvent
	| ClaimEvent
	| RequestEvent
	| WriteEvent
	| EntryRecordedEvent
	| ReaderEvent
	| StatusEvent
	| CompactionEvent;

/** A command the runner gives the child through `control.json`: begin the turn, or settle the memory work after it. */
export interface ReplayCommand {
	id: number;
	name: "turn" | "settle";
}

export interface ReplayProcessInput extends ReplayIdentity {
	version: 1;
	runDir: string;
	processDir: string;
	manifestFile: string;
	stop: number;
	backend: "file" | "postgres";
	dsnFile: string | null;
	partLayoutFile: string | null;
	eventsFile: string;
	writesFile: string;
	resultFile: string;
	servicesFile: string;
	recallTextFile: string;
	fixedIdSeed: number;
	database: string | null;
	seedTemplate: string | null;
	idSkipLine: ReplayLine;
	autoCompact: boolean;
	compactionPlanFile: string | null;
	control: ReplaySwitchControl | "";
	/**
	 * The run's limit, in ms, from the child's spawn: for it to report ready over RPC (`RpcClientOptions.readyTimeoutMs`),
	 * then for its turn and its settles.
	 */
	readyTimeoutMs: number;
	/** The run's limit, in ms, for the listener stand-in to hold answers that arrive during the turn before the turn's first model completion request is sent. */
	listenerHoldMs: number;
	/**
	 * OMP_TEST_REPLAY_DIAGNOSE=1 as the run read it: the process keeps raw error text and stderr, which can quote session
	 * content. Development only; without it the process's error records hold an error's name, code and digest.
	 */
	diagnose: boolean;
}

/** What a way's own services recorded (its services-<k>-<way>/service-events.jsonl), digests and counts only. */
export interface ReplayServiceEvidence {
	/** Each request the refusing proxy refused: the sha256 of its bytes and its byte count. */
	proxyRefusals: { digest: string; bytes: number }[];
}

export interface ReplayProcessResult extends ReplayIdentity {
	completed: boolean;
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	eventsFile: string;
	writesFile: string;
	compactionEntryFile: string | null;
	compactionRecordFile: string | null;
	fullFoldRecordFile: string | null;
	databaseDropped: boolean;
	/**
	 * Whether the session's stored bytes after the child exited are the prefix it resumed from (title
	 * slot aside) followed by exactly its committed writes, in order. "unaccounted" also leaves the
	 * result incomplete: some write path stored bytes no write event reported.
	 */
	storedBytes?: "matched" | "unaccounted";
	/**
	 * PostgreSQL ways: the EXPLAIN evidence of the statements the counting proxy recorded, written after the child exited
	 * and before the stop database was dropped (`explain.jsonl` beside the events). Evidence only, no pass condition.
	 */
	explain?: {
		file: string;
		statements: number;
		distinct: number;
		analyzed: number;
		planned: number;
		skipped: number;
		errors: number;
	};
	/** The child's peak resident set in bytes, sampled every 250 ms and at each event, or null when it wrote none. */
	peakRssBytes?: number | null;
	/**
	 * The wall-clock time, in milliseconds since the epoch, from which the child's events count `elapsedMs`: an event
	 * happened at this time plus its `elapsedMs`. Null or absent where the child wrote no clock.
	 */
	clockOriginEpochMs?: number | null;
	/**
	 * The process that passed the run's RSS limit (OMP_TEST_REPLAY_RSS_LIMIT_MIB) and the sample that passed it: the
	 * child, which the runner then hard-killed, or the runner itself, which then stopped the child and failed the way.
	 * Null or absent where neither passed it.
	 */
	rssLimit?: { process: "child" | "parent"; rssBytes: number; limitBytes: number } | null;
	/**
	 * What the way's services recorded, read after their host exited (`startReplayServices`' `stop`); null where their
	 * events file could not be read whole.
	 */
	services: ReplayServiceEvidence | null;
	/**
	 * True where the way failed, so the runner may have stopped or killed its child inside an append, and its events file
	 * ended inside a line, which the runner's read left out. Absent where every line ended.
	 */
	eventsLineCut?: boolean;
	/**
	 * The way's own compaction record as the writer measures it (stringifyDeepJson UTF-8 bytes): the whole record, its
	 * id set, and its `pi-envoy.card-times` state (0 where absent); null where the way wrote no compaction.
	 */
	compactionRecordSizes: { recordBytes: number; idSetBytes: number; cardTimesBytes: number } | null;
	/** The input's `diagnose`: whether the process kept raw error text and stderr. */
	diagnose: boolean;
}

/** A reader call a comparison paired: its place among its way's compared readers, its reader and its phase. */
export interface ReplayReaderCall {
	index: number;
	reader: string;
	phase: ReplayPhase;
}

/**
 * The calls a reader comparison paired: the partial way's, null where the comparison took the full way's call out as
 * one the control's fault left unanswered on the partial way, and the full way's.
 */
export interface ReplayReaderPair {
	partial: ReplayReaderCall | null;
	full: ReplayReaderCall;
}

export interface ReplayFailure {
	code: string;
	stop: number;
	way?: ReplayWay;
	operation?: number;
	eventOrder?: number;
	path?: string;
	digest?: string;
	entries?: { id: string; kind: string; operation: number; operationName: string }[];
	/**
	 * The storage call (`read:<readId>`) or the database statement (`statement:<connection>.<execution>`) the failure
	 * names, where it names one: a control's consequent code counts only on its predicted code's call.
	 */
	call?: string;
	/**
	 * The calls a reader comparison's failure compared. Their places are equal where it paired the readers in order, and
	 * differ on a pair it made again once it took out the calls a control left unanswered. The failure for a call it took
	 * out names only the full way's call, with `partial: null`.
	 */
	pair?: ReplayReaderPair;
}

/** What a storage call or database statement a failure names did, as a control receipt checks it. */
export interface ReplayCallEvidence {
	way: ReplayWay;
	call: string;
	/** The stored byte ranges a storage call yielded. */
	yielded: ByteRange[];
	/** The database statements that ran for a storage call. */
	statements: number;
	/** The parts a call's or a statement's rows returned: each physical part, and the stored range of it returned. */
	parts: { partStart: number; partStoredBytes: number; range: ByteRange }[];
}

/**
 * How a control commit's change compares with its patch: `verified` where the commit's one parent is the base, its
 * trailer is the sha256 of `controls/<name>.patch`, and its tree is the base tree with the control's restored paths
 * and that patch applied.
 */
export type ReplayControlPatchCheck =
	| "verified"
	| "parent-mismatch"
	| "patch-digest-mismatch"
	| "tree-mismatch"
	| "unknown-control";

/** A Git checkout a run used, as it stood when the run started. */
export interface ReplayTreeIdentity {
	root: string;
	/** HEAD's commit; null where `root` is in no Git checkout. */
	commit: string | null;
	/** Whether Git's porcelain status reports no staged, unstaged or untracked change. */
	clean: boolean;
	/**
	 * The control HEAD's commit plants (its `Replay-Control` trailer), the sha256 of the `controls/<name>.patch` bytes
	 * the commit applied (its `Replay-Control-Patch` trailer), the commit it was made on (its parent), the tree a
	 * switch-off run of the control runs, and how the commit's change compares with that patch.
	 */
	control: { name: string; patchSha256: string; base: string | null; patch: ReplayControlPatchCheck } | null;
}

/** What every receipt of a run records about the run itself. */
export interface ReplayRunIdentity {
	/** OMP_TEST_REPLAY_CONTROL as the run read it; empty for a run with no control. */
	control: string;
	/** The stops a development run replayed (OMP_TEST_REPLAY_ONLY_STOPS); null where it replayed every eligible stop. */
	developmentSubset: number[] | null;
	/** Whether the run kept raw error text in its directory (OMP_TEST_REPLAY_DIAGNOSE=1), which a final run refuses. */
	diagnose: boolean;
	trees: { fork: ReplayTreeIdentity; legion: ReplayTreeIdentity };
}

/** What a run of the generated 5-day session (rv3-size.test.ts) records: the trees it ran, digests and counts. */
export interface ReplayGeneratedSizeReceipt {
	version: 1;
	/** OMP_TEST_REPLAY_CONTROL as the run read it; empty for a run with no control. */
	control: string;
	/** The fork and the Legion tree whose plugins the run loaded; null where the fixture stopped before reading them. */
	trees: { fork: ReplayTreeIdentity; legion: ReplayTreeIdentity } | null;
	/** The plugin entries the run loaded, as given. */
	pluginEntries: string[];
	/** The fixture's failure code; null where it built every record. */
	failure: string | null;
	/**
	 * The plugin reducers the run declared: their ids, the head's ids it lacked, the digest of their identities, and the
	 * carry rules' digest; null where the fixture stopped before loading them.
	 */
	declarations: { ids: string[]; removed: string[]; plugins: string; rules: string } | null;
	hours: number;
	compactions: number;
	/**
	 * Compactions whose record holds its id set over every entry before the cut, within the writer's cap, with no
	 * resumeLeftOut, and whose readers answer as a full read does.
	 */
	held: number;
	/** Each compaction's record bytes as the writer measures them, in order; null where it holds none. */
	recordBytes: (number | null)[];
	maxCardStateBytes: number | null;
	/** sha256 of JSON.stringify of the receipt without this field. */
	receiptDigest: string;
}

/** A control run's verdict: its predicted failure, the fault's other failures, and every failure besides. */
export interface ReplayControlVerdict {
	name: string;
	predicted: string;
	predictedCount: number;
	/** The declared consequent codes that fired on the predicted code's call, by code. */
	consequent: Record<string, number>;
	other: ReplayFailure[];
	/**
	 * Whether the run shows the control: its predicted code, at each of its stops where the fault fires at each, only
	 * declared consequences on the same call, and a clean receipt of each of its stops with the switch off.
	 */
	counted: boolean;
}

/** The storage calls the check names as outside an append's ordinary-stream duplicate budget. */
export type ReplayExemptCall = "header" | "lease-claim" | "walk" | "named-line" | "set-aside" | "counted";

export interface ReplayReadClassification {
	operation: number;
	readId: number;
	cause: string;
	whole: boolean;
	allowed: boolean;
	bytes: number;
	fetches: number;
	ranges: ByteRange[];
	appendEpoch?: string | number;
	calls?: { connection: number; execution: number; repeatedParts: number }[];
	exempt?: ReplayExemptCall;
}

export interface ReplayAccounting {
	stop: number;
	failures: ReplayFailure[];
	reads: ReplayReadClassification[];
	wholeSessionRead: boolean;
	yieldedBytes: number;
	databasePayloadBytes: number;
	databasePartFetches: number;
	databaseSessionFetches: number;
	databaseMetadataRows: number;
	boundaryBytes: number;
	/** The blob-table rows the way fetched, by content digest: the content's bytes and how many rows returned it. */
	blobFetches: { digest: string; bytes: number; fetches: number }[];
}

export interface ReplayAccountingInput {
	manifest: ReplayManifest;
	stop: ReplayStop;
	events: readonly ReplayEvent[];
	transcriptFile?: string;
	sessionPath?: string;
	headerSnapshots?: { path: string; file: string; bytes: number; sha256: string }[];
	partLayoutFile?: string;
	backend?: "file" | "postgres";
	positions?: ReplayPositionReader;
	/**
	 * The head's plugin reducers by id, which the accounting folds from the stop's record over the tail to decide dropped
	 * keys; it takes the core reducers itself.
	 */
	reducers?: ReadonlyMap<string, AnySessionReducer>;
}

export interface ReplayCompactionPlan {
	model: Model;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
	thresholdTokens: number;
	graceTokens: number;
	settingsFile: string;
	method: CompactionMethod;
	contextWindow: number;
}

export interface ReplayCompactionProof {
	stop: number;
	failures: ReplayFailure[];
	entryFile: string | null;
	recordFile: string | null;
	entryDigest: string | null;
	recordDigest: string | null;
}

export interface ReplayVerdict {
	/** The stops a development run replayed; absent where it replayed every eligible stop. */
	developmentSubset?: number[];
	status: "pass" | "fail" | "decision-required";
	failures: ReplayFailure[];
	eligibleCompactions: number;
	wholeReadCompactions: number;
	comparisonStops: number[];
	control?: ReplayControlVerdict;
}
