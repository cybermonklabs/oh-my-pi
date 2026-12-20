import type { Model } from "@oh-my-pi/pi-ai";
import type { CompactionMethod } from "../../../src/session/compaction-methods";
import type { SessionEntry } from "../../../src/session/session-entries";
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
	answersLine: ByteRange | null;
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
	stops: ReplayStop[];
	comparisonStops: number[];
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
	/** On a `pi-envoy.rerun` begin: the history loads the read before the rerun started, which ended before it. */
	rerunLoads?: number[];
}

export interface OpenEvent extends ReplayEventBase {
	kind: "open";
	path: "partial" | "full";
	recordId: string | null;
	cutId: string | null;
	cause: "record" | "tail-rule" | "clock" | "digest" | "fence" | "hook" | "other";
	errorId?: number;
}

export interface ThrowEvent extends ReplayEventBase {
	kind: "throw";
	errorId: number;
	reducer?: string;
	caller: string;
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
	source?: "session-content" | "part" | "metadata";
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
}

export interface ClaimEvent extends ReplayEventBase {
	kind: "claim";
	point: "acquire" | "heartbeat" | "before-read" | "after-read" | "release";
	claimId: number;
	confirmed: boolean;
	lost: boolean;
}

export interface RequestEvent extends ReplayEventBase {
	kind: "request";
	service: "hindsight" | "model" | "dispatch" | "listener" | "daemon";
	requestKind: string;
	requestId: number;
	bodyFile: string | null;
	bodyDigest: string;
	probe: boolean;
	turnOwned: boolean;
	point: "sent" | "received" | "answered" | "error";
	answeredInProcess?: boolean;
	connectionOpened?: boolean;
	client?: "real-hindsight";
	method?: string;
	pathDigest?: string;
	targetFile?: string;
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
		| "entry-id-collision";
	ok: boolean;
	count?: number;
	digest?: string;
	file?: string;
	readId?: number;
	errorId?: number;
	detail?: string;
	settings?: { mode: "append"; retainEveryTurns: number; overlapTurns: number; scopeDigest: string };
	reused?: boolean;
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
	| ReaderEvent
	| StatusEvent
	| CompactionEvent;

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
	/** The run's limit, in ms, for the child to report ready over RPC (`RpcClientOptions.readyTimeoutMs`). */
	readyTimeoutMs: number;
	/** The run's limit, in ms, for the listener stand-in to hold answers that arrive during the turn before the turn's first model completion request is sent. */
	listenerHoldMs: number;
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
	 * The compat keys (dotted paths under `compat`) the child's models.yml left out of the recorded descriptor because
	 * the product's models.yml schema refuses them; the capability probe still compares the whole descriptor.
	 */
	modelsCompatDropped?: string[];
}

export interface ReplayFailure {
	code: string;
	stop: number;
	way?: ReplayWay;
	operation?: number;
	eventOrder?: number;
	path?: string;
	digest?: string;
	/**
	 * The storage call (`read:<readId>`) or the database statement (`statement:<connection>.<execution>`) the failure
	 * names, where it names one: a control's consequent code counts only on its predicted code's call.
	 */
	call?: string;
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

/** A Git checkout a run used, as it stood when the run started. */
export interface ReplayTreeIdentity {
	root: string;
	/** HEAD's commit; null where `root` is in no Git checkout. */
	commit: string | null;
	/** Whether Git's porcelain status reports no staged, unstaged or untracked change. */
	clean: boolean;
	/**
	 * The control HEAD's commit plants (its `Replay-Control` trailer), the digest of that commit's diff, and the commit
	 * it was made on (its parent), the tree a switch-off run of the control runs.
	 */
	control: { name: string; patchSha256: string; base: string | null } | null;
}

/** What every receipt of a run records about the run itself. */
export interface ReplayRunIdentity {
	/** OMP_TEST_REPLAY_CONTROL as the run read it; empty for a run with no control. */
	control: string;
	/** The stops a development run replayed (OMP_TEST_REPLAY_ONLY_STOPS); null where it replayed every eligible stop. */
	developmentSubset: number[] | null;
	trees: { fork: ReplayTreeIdentity; legion: ReplayTreeIdentity };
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
	 * Whether the run shows the control: its predicted code, only declared consequences on the same call, and a clean
	 * receipt of each of its stops with the switch off.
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
	status: "pass" | "fail" | "decision-required";
	failures: ReplayFailure[];
	eligibleCompactions: number;
	wholeReadCompactions: number;
	comparisonStops: number[];
	control?: ReplayControlVerdict;
}
