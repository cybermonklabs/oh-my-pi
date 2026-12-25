import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { isHindsightAppendEntryData, isHindsightAppendPendingEntryData } from "../../../src/hindsight/append-entry";
import { markerPosition } from "../../../src/hindsight/retain-entry";
import { RESUME_RECORD_MAX_BYTES } from "../../../src/session/resume-record";
import type { ResumeRecord, SessionEntry } from "../../../src/session/session-entries";
import { decodeReducerState } from "../../../src/session/session-reducers";
import { REPLAY_ACCOUNTING_FAILURE_CODES } from "./accounting";
import { compareReplayRuns, confinedSnapshot, sha256 } from "./compare";
import type {
	ReplayAccounting,
	ReplayCallEvidence,
	ReplayCompactionProof,
	ReplayControlVerdict,
	ReplayEvent,
	ReplayFailure,
	ReplayGeneratedSizeReceipt,
	ReplayLine,
	ReplayManifest,
	ReplayProcessResult,
	ReplayRunIdentity,
	ReplayStop,
	ReplayVerdict,
	RequestEvent,
	StorageEvent,
} from "./contracts";
import { isReplayControl, REPLAY_CONTROLS, type ReplayControlSpec } from "./controls";
import { attributeThrows, isWithinOperation, operationParents } from "./fences";
import { replayModelKey, replayModelsDevCatalog } from "./network-guard";
import { selectReplayStops } from "./stop-selection";

export interface ReplayVerdictRun {
	result: ReplayProcessResult;
	events: readonly ReplayEvent[];
	accounting: ReplayAccounting;
}
export interface ReplayVerdictInput {
	manifest: ReplayManifest;
	runs: ReplayVerdictRun[];
	compactions: readonly ReplayCompactionProof[];
	run: ReplayRunIdentity;
	/** For a control run: the receipts of its stops from a run with the switch off. */
	baselineReceipts?: readonly ReplayStopReceipt[];
	/** The generated five-day session's receipt (rv3-size.test.ts) of the same trees and control. */
	generatedReceipt?: ReplayGeneratedSizeReceipt;
}

/** The storage call or the database statement `event` belongs to, as `ReplayFailure.call` names it. */
function callOf(event: ReplayEvent | undefined): string | undefined {
	if ((event?.kind === "storage" || event?.kind === "database") && event.readId !== undefined)
		return `read:${event.readId}`;
	return event?.kind === "database" ? `statement:${event.connection}.${event.execution}` : undefined;
}

function externalFailure(failure: ReplayFailure, code: string, stop: number, call?: string): ReplayFailure {
	// A compaction proof's codes are the verifier's fixed names; another external failure keeps only a known code.
	const known =
		(code === "accounting-failure" &&
			(REPLAY_ACCOUNTING_FAILURE_CODES as readonly string[]).includes(failure.code)) ||
		(code === "compaction-failure" && /^[a-z]+(?:-[a-z0-9]+)+$/.test(failure.code));
	return {
		code: known ? failure.code : code,
		stop,
		way: failure.way,
		operation: failure.operation,
		eventOrder: failure.eventOrder,
		...(failure.entries && { entries: failure.entries }),
		digest: sha256(JSON.stringify(failure)),
		call,
	};
}

/** `run`'s accounting failures as its stop's failures: each keeps a known code and names its storage call or statement. */
function accountingFailures(run: ReplayVerdictRun, stop: number): ReplayFailure[] {
	const byOrder = new Map(run.events.map(event => [event.order, event]));
	return run.accounting.failures.map(failure =>
		externalFailure(
			failure,
			"accounting-failure",
			stop,
			callOf(failure.eventOrder === undefined ? undefined : byOrder.get(failure.eventOrder)),
		),
	);
}

/** How many memory transcript items of the resume record in `bytes` hold a proof; null where that state is unreadable. */
function provedItems(bytes: Uint8Array): number | null {
	try {
		const record = JSON.parse(new TextDecoder().decode(bytes)) as ResumeRecord;
		if (!Object.hasOwn(record.reducers.states, "core.memory-transcript")) return 0;
		const state = decodeReducerState(record.reducers, "core.memory-transcript");
		if (!isRecord(state) || !isRecord(state.items)) return null;
		return Object.values(state.items).filter(item => isRecord(item) && item.proof !== undefined).length;
	} catch {
		return null;
	}
}

/** A way's append operations outside compaction, and the storage events that ran within them. */
function appendStorage(
	events: readonly ReplayEvent[],
	parents: ReadonlyMap<number, number>,
): { operations: number[]; reads: StorageEvent[] } {
	const operations = events
		.filter(
			event =>
				event.kind === "operation" &&
				event.point === "begin" &&
				event.phase !== "compaction" &&
				(event.name === "hindsight.append" ||
					event.name === "hindsight.retain" ||
					(event.reducer === "core.memory-transcript" && event.phase === "retain")),
		)
		.map(event => event.operation);
	const reads = events.filter(
		(event): event is StorageEvent =>
			event.kind === "storage" &&
			operations.some(operation => isWithinOperation(event.operation, operation, parents)),
	);
	return { operations, reads };
}

/** The accounting's classification of each storage read begun among `reads`, by cause: the reads and their bytes. */
function appendReadCauses(
	reads: readonly StorageEvent[],
	accounting: ReplayAccounting,
): Record<string, { reads: number; bytes: number }> {
	const begun = new Set(reads.flatMap(event => (event.point === "begin" ? [event.readId] : [])));
	const causes: Record<string, { reads: number; bytes: number }> = {};
	for (const read of accounting.reads) {
		if (!begun.has(read.readId)) continue;
		const cause = (causes[read.cause] ??= { reads: 0, bytes: 0 });
		cause.reads++;
		cause.bytes += read.bytes;
	}
	return causes;
}

/**
 * A way's append figures beside its reads: the database payload bytes and the part or session-row fetches its storage
 * calls returned, the windows its position stream read, its time and the peak resident memory while it ran (null
 * where an append operation never ended), and the stream mismatches within it.
 */
function appendFigures(
	run: ReplayVerdictRun,
	append: { operations: number[]; reads: StorageEvent[] },
	parents: ReadonlyMap<number, number>,
) {
	const readIds = new Set(append.reads.map(event => event.readId));
	let databasePayloadBytes = 0;
	let databaseFetches = 0;
	for (const event of run.events) {
		if (
			event.kind !== "database" ||
			event.point !== "row" ||
			event.readId === undefined ||
			!readIds.has(event.readId) ||
			(event.source !== "part" && event.source !== "session-content")
		)
			continue;
		databaseFetches++;
		for (const payload of event.payloads ?? []) databasePayloadBytes += payload.range.bytes;
	}
	let elapsedMs: number | null = 0;
	let peakRssBytes: number | null = 0;
	for (const operation of append.operations) {
		const begin = run.events.findIndex(
			event => event.kind === "operation" && event.point === "begin" && event.operation === operation,
		);
		const end = run.events.findIndex(
			(event, index) =>
				index > begin &&
				event.kind === "operation" &&
				(event.point === "end" || event.point === "error") &&
				event.operation === operation,
		);
		if (begin < 0 || end < 0 || elapsedMs === null || peakRssBytes === null) {
			elapsedMs = null;
			peakRssBytes = null;
			continue;
		}
		elapsedMs += run.events[end]!.elapsedMs - run.events[begin]!.elapsedMs;
		for (let index = begin; index <= end; index++) peakRssBytes = Math.max(peakRssBytes, run.events[index]!.rssBytes);
	}
	return {
		databasePayloadBytes,
		databaseFetches,
		windows: run.accounting.reads
			.filter(read => readIds.has(read.readId) && read.cause === "position-stream")
			.flatMap(read => read.ranges.map(range => ({ start: range.start, bytes: range.bytes }))),
		elapsedMs,
		peakRssBytes,
		streamMismatches: run.events.filter(
			event =>
				event.kind === "status" &&
				event.name === "stream-mismatch" &&
				append.operations.some(operation => isWithinOperation(event.operation, operation, parents)),
		).length,
	};
}

/**
 * Each classified read's reducer (the nearest operation of its own that names one, or for a history load the reducer
 * whose typed error caused it), its time from its first event to its end, and the peak resident memory between them.
 */
function readMeasures(
	run: ReplayVerdictRun,
	parents: ReadonlyMap<number, number>,
): Map<number, { reducer: string | null; elapsedMs: number | null; peakRssBytes: number | null }> {
	const reducers = new Map<number, string>();
	const storageBegin = new Map<number, number>();
	const storageEnd = new Map<number, number>();
	const atOrder = new Map<number, number>();
	const loadEnd = new Map<number, number>();
	const errors = new Map<number, string | undefined>();
	for (const [index, event] of run.events.entries()) {
		atOrder.set(event.order, index);
		if (event.kind === "operation" && event.point === "begin" && event.reducer)
			reducers.set(event.operation, event.reducer);
		if (event.kind === "throw") errors.set(event.errorId, event.reducer);
		if (event.kind === "storage" && event.point === "begin" && !storageBegin.has(event.readId))
			storageBegin.set(event.readId, index);
		if (event.kind === "storage" && (event.point === "end" || event.point === "error"))
			storageEnd.set(event.readId, index);
		if (event.kind === "load" && (event.point === "end" || event.point === "error")) loadEnd.set(event.loadId, index);
	}
	const measures = new Map<
		number,
		{ reducer: string | null; elapsedMs: number | null; peakRssBytes: number | null }
	>();
	for (const read of run.accounting.reads) {
		const begin = read.readId < 0 ? atOrder.get(-read.readId) : storageBegin.get(read.readId);
		const opening = begin === undefined ? undefined : run.events[begin];
		const end = opening?.kind === "load" ? loadEnd.get(opening.loadId) : storageEnd.get(read.readId);
		let reducer: string | null = null;
		if (opening?.kind === "load")
			reducer = opening.causeErrorId === undefined ? null : (errors.get(opening.causeErrorId) ?? null);
		else
			for (let operation: number | undefined = read.operation, steps = 0; operation !== undefined; steps++) {
				reducer = reducers.get(operation) ?? null;
				if (reducer !== null || steps > parents.size) break;
				operation = parents.get(operation);
			}
		let elapsedMs: number | null = null;
		let peakRssBytes: number | null = null;
		if (opening && begin !== undefined && end !== undefined && end >= begin) {
			elapsedMs = run.events[end]!.elapsedMs - opening.elapsedMs;
			peakRssBytes = 0;
			for (let index = begin; index <= end; index++)
				peakRssBytes = Math.max(peakRssBytes, run.events[index]!.rssBytes);
		}
		measures.set(read.readId, { reducer, elapsedMs, peakRssBytes });
	}
	return measures;
}

/** The entry `id` as the stop's work file stores it, at the line `manifest.linesFile` gives for it; null when absent. */
async function storedEntry(manifest: ReplayManifest, id: string): Promise<Record<string, unknown> | null> {
	for (const text of (await Bun.file(manifest.linesFile).text()).split("\n")) {
		if (!text) continue;
		const line = JSON.parse(text) as ReplayLine;
		if (line.id !== id) continue;
		const bytes = new Uint8Array(
			await Bun.file(manifest.work.path)
				.slice(line.start, line.start + line.bytes)
				.arrayBuffer(),
		);
		if (bytes.length !== line.bytes || sha256(bytes) !== line.digest) throw new Error("replay-stored-line-mismatch");
		const entry: unknown = JSON.parse(new TextDecoder().decode(bytes));
		return entry !== null && typeof entry === "object" && !Array.isArray(entry)
			? (entry as Record<string, unknown>)
			: null;
	}
	return null;
}

async function verifyRun(manifest: ReplayManifest, stop: ReplayStop, run: ReplayVerdictRun): Promise<ReplayFailure[]> {
	const { events, result, accounting } = run;
	const failures: ReplayFailure[] = [];
	const fail = (code: string, event?: ReplayEvent, digest?: string, call = callOf(event)): void => {
		failures.push({
			code,
			stop: stop.k,
			way: result.way,
			operation: event?.operation,
			eventOrder: event?.order,
			digest,
			call,
		});
	};
	if (!result.completed || result.exitCode !== 0 || result.signal !== null || result.timedOut)
		fail("process-incomplete");
	if (result.rssLimit) fail(`process-rss-limit-${result.rssLimit.process}`);
	if (!result.databaseDropped) fail("database-not-dropped");
	// Every way reads its stored session back after the child exits; a rewrite the observer never saw shows only there.
	if (result.storedBytes !== "matched")
		fail(result.storedBytes === "unaccounted" ? "stored-bytes-unaccounted" : "stored-bytes-unchecked");
	if (accounting.stop !== stop.k) fail("accounting-stop-mismatch");
	failures.push(...accountingFailures(run, stop.k));
	for (const read of accounting.reads)
		if (!read.allowed) fail("accounting-read-refused", undefined, undefined, `read:${read.readId}`);
	// The way's own services: a request the refusing proxy refused fails the run.
	if (!result.services) fail("service-evidence-missing");
	else for (const refusal of result.services.proxyRefusals) fail("proxy-refused", undefined, refusal.digest);
	let priorOrder = -1;
	for (const event of events) {
		if (
			!Number.isSafeInteger(event.order) ||
			event.order <= priorOrder ||
			event.process !== result.process ||
			event.stop !== result.stop ||
			event.way !== result.way
		)
			fail("event-identity-order-invalid", event);
		priorOrder = event.order;
		if (
			!Number.isFinite(event.elapsedMs) ||
			!Number.isFinite(event.rssBytes) ||
			event.elapsedMs < 0 ||
			event.rssBytes < 0
		)
			fail("event-measurement-invalid", event);
	}
	let parents: ReadonlyMap<number, number>;
	try {
		parents = operationParents(events);
		for (const [operation, parent] of parents)
			if (isWithinOperation(parent, operation, parents)) {
				fail("operation-parent-cycle");
				return failures;
			}
	} catch {
		fail("operation-parent-conflict");
		return failures;
	}
	const firstModel = events.find(
		(event): event is RequestEvent =>
			event.kind === "request" && event.service === "model" && event.turnOwned && event.point === "sent",
	);
	if (!firstModel) fail("provider-request-missing");
	const firstModelOrder = firstModel?.order ?? Infinity;
	const opens = events.filter(event => event.kind === "open");
	if (result.way === "partial") {
		const admitted = opens[0];
		if (
			!admitted ||
			admitted.kind !== "open" ||
			admitted.path !== "partial" ||
			admitted.cause !== "record" ||
			admitted.recordId !== stop.compactionId ||
			admitted.cutId !== stop.cut.id
		)
			fail("partial-admission-invalid", admitted);
		for (const event of opens.slice(1))
			if (event.kind === "open" && event.path === "full" && event.cause !== "hook" && event.cause !== "fence")
				fail("open-full-unexplained", event);
	} else if (!opens.some(event => event.kind === "open" && event.path === "full")) fail("reference-open-missing");
	const guards = ["clock before record", "resume declarations or states changed"];
	for (const event of events) {
		if (event.guard === "clock" || event.guard === "digest") fail("admission-guard", event);
		if (event.kind === "open" && (event.cause === "clock" || event.cause === "digest"))
			fail("admission-guard", event);
		if (
			(event.kind === "load" || event.kind === "storage" || event.kind === "operation") &&
			event.reason &&
			guards.some(reason => event.reason === reason || event.reason === sha256(reason))
		)
			fail("admission-guard", event);
		if (
			event.kind === "status" &&
			(event.name === "network-refused" ||
				event.name === "retain-failed" ||
				(event.name !== "spawn" && event.name !== "stream-mismatch" && !event.ok))
		)
			fail(
				event.name === "network-refused" ||
					event.name === "retain-failed" ||
					event.name === "listener-hold-expired" ||
					event.name === "entry-id-collision" ||
					event.name === "sql-unsent" ||
					event.name === "compaction-attempt-unrecorded"
					? event.name
					: "status-refused",
				event,
			);
		if (
			(event.kind === "request" ||
				event.kind === "reader" ||
				event.kind === "storage" ||
				event.kind === "load" ||
				event.kind === "operation" ||
				event.kind === "database") &&
			event.point === "error"
		) {
			const typed =
				(event.kind === "reader" || event.kind === "operation") &&
				events.some(thrown => thrown.kind === "throw" && thrown.errorId === event.errorId);
			if (!typed) fail("observed-operation-error", event);
		}
	}
	for (const name of ["startup-complete", "get-state", "hindsight-ready"] as const) {
		if (
			!events.some(
				event => event.kind === "status" && event.name === name && event.ok && event.order < firstModelOrder,
			)
		)
			fail("startup-evidence-missing", undefined, sha256(name));
	}
	const scopeDigest = sha256(manifest.scope);
	const scopes = events.filter(event => event.kind === "status" && event.name === "scope");
	if (
		scopes.length === 0 ||
		scopes.some(event => event.kind !== "status" || !event.ok || event.count !== 1 || event.digest !== scopeDigest)
	)
		fail("scope-mismatch");
	if (
		!events.some(
			event =>
				event.kind === "status" && event.name === "project-label" && event.ok && event.digest === sha256("legion"),
		)
	)
		fail("project-label-mismatch");
	const settings = events.filter(event => event.kind === "status" && event.name === "hindsight-settings");
	if (
		settings.length === 0 ||
		settings.some(
			event =>
				event.kind !== "status" ||
				!event.ok ||
				!event.settings ||
				event.settings.mode !== "append" ||
				event.settings.retainEveryTurns !== 1 ||
				event.settings.overlapTurns !== 0 ||
				event.settings.scopeDigest !== scopeDigest,
		)
	)
		fail("hindsight-settings-invalid");
	if (
		!events.some(
			event => event.kind === "status" && event.name === "capability-probe" && event.ok && event.count === 0,
		)
	)
		fail("capability-probe-evidence-missing");
	// Each reader answers by its point in the check: the phase-stall reader by the end of the open, which the RPC
	// startup's settling marks; the trial-journal reader, and the card-times reader where the turn's first request
	// carries the stop's cards, by that request.
	const openEnd =
		events.find(event => event.kind === "status" && event.name === "startup-complete" && event.ok)?.order ??
		-Infinity;
	const requiredReaders: { name: string; phase: "open" | "turn"; by: number }[] = [
		{ name: "pi-legion.phase-stall", phase: "open", by: openEnd },
		{ name: "pi-legion.trial-journal", phase: "turn", by: firstModelOrder },
	];
	if (stop.cards > 0) requiredReaders.push({ name: "pi-envoy.card-times", phase: "turn", by: firstModelOrder });
	for (const reader of requiredReaders) {
		const begins = events.filter(
			event =>
				event.kind === "reader" &&
				event.reader === reader.name &&
				event.point === "begin" &&
				event.phase === reader.phase &&
				event.order < reader.by,
		);
		// A reader without its reducer hits the fence: that call ends in the typed error. A plugin that reads through its
		// history read (`readHistory`) calls the reader again once the load the error starts has read the session, so it
		// ran where a call answered by its point; a bare call, as pi-legion reads its trial journal, is not made again.
		const answered = begins.some(begin =>
			events.some(
				event =>
					event.kind === "reader" &&
					event.reader === reader.name &&
					event.point === "end" &&
					event.operation === begin.operation &&
					event.phase === reader.phase &&
					event.order > begin.order &&
					event.order < reader.by,
			),
		);
		if (!answered) fail("reader-missing", begins[0], sha256(reader.name));
	}
	const requests = events.filter((event): event is RequestEvent => event.kind === "request");
	// A request no stand-in answers (an unknown route, a stand-in's 404) is refused, whatever point it reached.
	for (const request of requests) if (request.refused) fail("request-refused", request);
	const probes = requests.filter(event => event.probe && event.point === "sent");
	if (probes.length !== 1) fail("bank-probe-missing");
	for (const probe of probes) {
		const received = requests.find(event => event.requestId === probe.requestId && event.point === "received");
		const answered = requests.find(event => event.requestId === probe.requestId && event.point === "answered");
		if (
			probe.service !== "hindsight" ||
			probe.requestKind !== "bank-config" ||
			probe.client !== "real-hindsight" ||
			probe.turnOwned ||
			(probe.phase !== "startup" && probe.phase !== "open" && probe.phase !== "state") ||
			probe.connectionOpened !== false ||
			!received ||
			received.order <= probe.order ||
			!answered ||
			answered.order <= received.order ||
			answered.order >= firstModelOrder ||
			answered.answeredInProcess !== true ||
			answered.connectionOpened !== false
		)
			fail("bank-probe-invalid", probe);
	}
	for (const request of requests.filter(event => event.point === "sent")) {
		if (
			!requests.some(
				event => event.requestId === request.requestId && event.point === "answered" && event.order > request.order,
			)
		)
			fail("request-unsettled", request);
		const received = requests.find(
			event => event.requestId === request.requestId && event.point === "received" && event.order > request.order,
		);
		if (
			!received ||
			received.service !== request.service ||
			received.requestKind !== request.requestKind ||
			received.turnOwned !== request.turnOwned ||
			received.probe !== request.probe ||
			received.bodyDigest !== request.bodyDigest
		)
			fail("request-not-received", request);
		for (const captured of [request, received]) {
			if (!captured || captured.probe || (captured.service !== "hindsight" && captured.service !== "model"))
				continue;
			if (!captured.targetFile || !captured.method || !captured.pathDigest) {
				fail("request-target-missing", captured);
				continue;
			}
			try {
				if (sha256(await confinedSnapshot(captured.targetFile, manifest.runDir)) !== captured.pathDigest)
					fail("request-target-digest-mismatch", captured);
			} catch {
				fail("request-target-snapshot-invalid", captured);
			}
		}
		if (received?.bodyFile) {
			try {
				if (sha256(await confinedSnapshot(received.bodyFile, manifest.runDir)) !== received.bodyDigest)
					fail("request-body-digest-mismatch", received);
			} catch {
				fail("request-body-snapshot-invalid", received);
			}
		} else if (received && received.bodyDigest !== sha256("")) fail("request-body-snapshot-missing", received);
		if (request.bodyFile) {
			try {
				if (sha256(await confinedSnapshot(request.bodyFile, manifest.runDir)) !== request.bodyDigest)
					fail("request-body-digest-mismatch", request);
			} catch {
				fail("request-body-snapshot-invalid", request);
			}
		} else if (request.bodyDigest !== sha256("")) fail("request-body-snapshot-missing", request);
	}
	const writtenEntries: { event: ReplayEvent; entry: Record<string, unknown> }[] = [];
	for (const event of events) {
		if (event.kind !== "write" || event.point !== "entry" || !event.entryFile) continue;
		try {
			const entry: unknown = JSON.parse(
				new TextDecoder().decode(await confinedSnapshot(event.entryFile, manifest.runDir)),
			);
			if (entry !== null && typeof entry === "object" && !Array.isArray(entry))
				writtenEntries.push({ event, entry: entry as Record<string, unknown> });
		} catch {
			fail("write-snapshot-invalid", event);
		}
	}
	const newUser = writtenEntries.find(
		item =>
			item.entry.type === "message" &&
			item.entry.message !== null &&
			typeof item.entry.message === "object" &&
			Reflect.get(item.entry.message, "role") === "user",
	);
	if (!newUser || typeof newUser.entry.id !== "string") fail("new-user-write-missing");
	const ownClaims = writtenEntries.filter(
		item =>
			item.event.kind === "write" &&
			item.event.turnOwned &&
			item.entry.type === "custom" &&
			item.entry.customType === "hindsight_append_pending",
	);
	const claimOperations = new Map<string, number>();
	for (const item of ownClaims) {
		const data = item.entry.data;
		if (
			!isHindsightAppendPendingEntryData(data) ||
			!newUser ||
			item.event.order <= newUser.event.order ||
			data.scopeCodes.map(code => String.fromCharCode(code)).join("") !== manifest.scope ||
			!writtenEntries.some(
				candidate =>
					candidate.event.order >= newUser.event.order &&
					candidate.event.order < item.event.order &&
					candidate.entry.id === data.lastEntryCodes.map(code => String.fromCharCode(code)).join(""),
			)
		) {
			fail("turn-claim-invalid", item.event);
			continue;
		}
		claimOperations.set(data.operationCodes.map(code => String.fromCharCode(code)).join(""), item.event.order);
	}
	const retains = requests.filter(
		event =>
			event.service === "hindsight" &&
			event.requestKind === "retain" &&
			event.turnOwned &&
			!event.probe &&
			event.point === "sent" &&
			event.phase !== "compaction",
	);
	if (retains.length === 0) fail("retain-missing");
	let lastSettledOrder = -1;
	const unfinishedId = stop.position.unfinishedId;
	const recordedNamed =
		stop.position.latestRecord?.id === unfinishedId ? stop.position.latestRecord?.namedId : undefined;
	const firstOwnClaim = ownClaims[0]?.event.order ?? Infinity;
	let recorded: Record<string, unknown> | null | undefined;
	let ownRetains = 0;
	const finishes: RequestEvent[] = [];
	/** The operation of the recorded append claim the turn finished, whose marker names that claim's operation. */
	let finishedOperation: string | undefined;
	for (const retain of retains) {
		const received = requests.find(
			event =>
				event.requestId === retain.requestId &&
				event.point === "received" &&
				event.service === "hindsight" &&
				event.requestKind === "retain" &&
				event.turnOwned &&
				event.order > retain.order,
		);
		const answered =
			received &&
			requests.find(
				event =>
					event.requestId === retain.requestId &&
					event.point === "answered" &&
					event.service === "hindsight" &&
					event.requestKind === "retain" &&
					event.turnOwned &&
					event.order > received.order,
			);
		if (!received) fail("retain-not-received", retain);
		if (!answered) fail("retain-not-settled", retain);
		else lastSettledOrder = Math.max(lastSettledOrder, answered.order);
		let operation: unknown;
		let bodyRead = true;
		try {
			const body: unknown = retain.bodyFile
				? JSON.parse(new TextDecoder().decode(await confinedSnapshot(retain.bodyFile, manifest.runDir)))
				: undefined;
			operation = body !== null && typeof body === "object" ? Reflect.get(body, "operation_id") : undefined;
		} catch {
			bodyRead = false;
			fail("turn-retain-body-invalid", retain);
		}
		if (typeof operation === "string" && (claimOperations.get(operation) ?? Infinity) < retain.order) {
			ownRetains++;
			continue;
		}
		// Before its own claim, the turn may finish the record the stop holds unfinished: by that record's own mode's
		// resend (an earlier-mode retain record's carries no operation, an append claim's carries the claim's), which a
		// turn-owned marker of that mode then completes by naming the record's entry, before the next retain.
		if (
			bodyRead &&
			answered &&
			unfinishedId !== null &&
			recordedNamed !== undefined &&
			retain.order < firstOwnClaim
		) {
			try {
				recorded ??= await storedEntry(manifest, unfinishedId);
			} catch {
				fail("unfinished-record-unreadable", retain);
			}
			const kind = recorded?.type === "custom" ? recorded.customType : undefined;
			const recordedOperation =
				kind === "hindsight_append_pending" && isHindsightAppendPendingEntryData(recorded?.data)
					? recorded.data.operationCodes.map(code => String.fromCharCode(code)).join("")
					: undefined;
			const resent =
				kind === "hindsight_retain_pending"
					? operation === undefined
					: recordedOperation !== undefined && operation === recordedOperation;
			const markerType = kind === "hindsight_retain_pending" ? "hindsight_retain" : "hindsight_append";
			const next = retains.find(later => later.order > retain.order)?.order ?? Infinity;
			if (
				resent &&
				writtenEntries.some(
					item =>
						item.event.kind === "write" &&
						item.event.turnOwned &&
						item.event.order > answered.order &&
						item.event.order < next &&
						item.entry.type === "custom" &&
						item.entry.customType === markerType &&
						markerPosition(item.entry as unknown as SessionEntry, manifest.scope) === recordedNamed,
				)
			) {
				finishes.push(retain);
				finishedOperation ??= recordedOperation;
				continue;
			}
		}
		fail("retain-not-current-turn", retain);
	}
	// A finish only goes before the turn's own retain, which still has to come.
	if (ownRetains === 0 && finishes.length > 0) fail("retain-not-current-turn", finishes.at(-1));
	const turnEnd = events.find(event => event.kind === "status" && event.name === "turn-complete" && event.ok);
	const idle = events.find(
		event =>
			event.kind === "status" &&
			event.name === "retain-idle" &&
			event.ok &&
			event.count === 0 &&
			event.order > lastSettledOrder &&
			event.order > (turnEnd?.order ?? Infinity),
	);
	if (!idle || retains.length === 0) fail("retain-not-idle");
	if (
		idle &&
		requests.some(
			event =>
				event.service === "hindsight" &&
				event.requestKind === "retain" &&
				event.turnOwned &&
				event.phase !== "compaction" &&
				event.order > idle.order,
		)
	)
		fail("retain-after-idle", idle);
	const reuse = events.filter(event => event.kind === "status" && event.name === "recall-reuse");
	if (
		reuse.length === 0 ||
		reuse.some(event => event.kind !== "status" || !event.ok || typeof event.reused !== "boolean")
	)
		fail("recall-reuse-evidence-missing");
	if (
		reuse.some(event => event.kind === "status" && event.reused) &&
		requests.some(
			event =>
				event.service === "hindsight" &&
				event.requestKind === "recall" &&
				event.turnOwned &&
				!event.probe &&
				event.point === "sent",
		)
	)
		fail("recall-reused-but-requested");
	const markerWrites = events.filter(
		event =>
			event.kind === "write" &&
			event.point === "entry" &&
			event.entryType === "hindsight_append" &&
			event.turnOwned &&
			event.phase !== "compaction",
	);
	if (markerWrites.length === 0) fail("turn-marker-missing");
	let writeMarkers = 0;
	for (const event of markerWrites) {
		if (event.kind !== "write") continue;
		if (event.scopeDigest !== scopeDigest || !event.entryFile) {
			fail("turn-marker-scope-mismatch", event);
			continue;
		}
		try {
			const entry: unknown = JSON.parse(
				new TextDecoder().decode(await confinedSnapshot(event.entryFile, manifest.runDir)),
			);
			const data: unknown = entry !== null && typeof entry === "object" ? Reflect.get(entry, "data") : undefined;
			if (
				!isHindsightAppendEntryData(data) ||
				data.scopeCodes.map(code => String.fromCharCode(code)).join("") !== manifest.scope ||
				data.refused
			) {
				fail("turn-marker-invalid", event);
				continue;
			}
			// A marker without entities only restates the document's state, which may name an earlier turn's
			// operation; the guard above already refused entities without their claim count.
			if (data.entities === undefined) continue;
			const markerOperation = data.lastOperationCodes.map(code => String.fromCharCode(code)).join("");
			if (claimOperations.has(markerOperation)) writeMarkers++;
			else if (
				markerOperation !== finishedOperation ||
				data.lastEntryCodes.map(code => String.fromCharCode(code)).join("") !== recordedNamed
			)
				fail("turn-marker-invalid", event);
		} catch {
			fail("turn-marker-snapshot-invalid", event);
		}
	}
	if (markerWrites.length > 0 && writeMarkers === 0) fail("turn-write-marker-missing");
	const { operations: appendOperations, reads: appendReads } = appendStorage(events, parents);
	// A partial append need not read storage: what it sends is compared with the full way's, so only an append
	// operation is required, and each storage read it does make must hold the confirmed lease below.
	if (result.way === "partial" && appendOperations.length === 0) fail("append-read-evidence-missing");
	// Stop selection names a stop whose held position lies before the cut: its append window starts among entries the
	// partial open left out, so the partial way must stream them, as a read the accounting classifies as the
	// position's stream; a read of the document's claims, a named line or an unfinished claim is no such read.
	if (
		result.way === "partial" &&
		stop.selectionReasons.includes("held-position-before-cut") &&
		!Object.hasOwn(appendReadCauses(appendReads, accounting), "position-stream")
	) {
		// The append's read that took the stretch's place: its counted whole read where it made one, else its stream
		// read the accounting refused for bytes outside the stretch. A named line or the document's claims it read first
		// is no such read.
		const begun = appendReads.filter(event => event.point === "begin");
		const replacing =
			begun.find(event => accounting.reads.some(read => read.readId === event.readId && read.whole)) ??
			begun.find(event => accounting.reads.some(read => read.readId === event.readId && !read.allowed));
		fail("append-stretch-not-streamed", undefined, undefined, replacing && `read:${replacing.readId}`);
	}
	if (appendReads.length > 0) {
		const first = appendReads[0]!;
		const last = appendReads.at(-1)!;
		const before = events.findLast(
			event => event.kind === "claim" && event.point === "before-read" && event.order < first.order,
		);
		const after = events.find(
			event => event.kind === "claim" && event.point === "after-read" && event.order > last.order,
		);
		const claim = before?.kind === "claim" ? before.claimId : undefined;
		if (
			claim === undefined ||
			before?.kind !== "claim" ||
			!before.confirmed ||
			before.lost ||
			after?.kind !== "claim" ||
			after.claimId !== claim ||
			!after.confirmed ||
			after.lost ||
			!events.some(
				event =>
					event.kind === "claim" &&
					event.point === "acquire" &&
					event.claimId === claim &&
					event.confirmed &&
					!event.lost &&
					event.order < first.order,
			)
		)
			fail("append-lease-unconfirmed", first);
		for (const event of appendReads) if (event.claimId !== claim) fail("append-lease-claim-mismatch", event);
		for (const event of events)
			if (
				event.kind === "claim" &&
				event.order >= (before?.order ?? first.order) &&
				event.order <= (after?.order ?? last.order) &&
				(event.claimId !== claim || event.lost || !event.confirmed || event.point === "release")
			)
				fail("append-lease-lost", event);
	}
	for (const event of events) {
		if (event.kind !== "database") continue;
		if (
			!event.joinTag ||
			!Number.isSafeInteger(event.connection) ||
			event.connection <= 0 ||
			!Number.isSafeInteger(event.execution) ||
			!Number.isSafeInteger(event.reservation) ||
			event.reservation <= 0 ||
			!Number.isSafeInteger(event.ordinal) ||
			event.ordinal <= 0 ||
			!Number.isSafeInteger(event.backendPid) ||
			event.backendPid <= 0
		) {
			fail("database-execution-unjoined", event);
			continue;
		}
		if (event.source === "metadata") continue;
		if (!Number.isSafeInteger(event.readId)) {
			fail("database-execution-unjoined", event);
			continue;
		}
		const read = events.find(
			candidate => candidate.kind === "storage" && candidate.readId === event.readId && candidate.point === "begin",
		);
		// The SQL runs in the backend method the storage read calls, a child operation of the read's own.
		if (
			read?.kind !== "storage" ||
			!isWithinOperation(event.operation, read.operation, parents) ||
			read.joinTag !== event.joinTag
		)
			fail("database-operation-mismatch", event);
	}
	const window = events.filter(event => !idle || event.order <= idle.order);
	failures.push(...attributeThrows(window, accounting.reads).failures);
	for (const event of window) {
		if (event.kind !== "status" || event.name !== "stream-mismatch") continue;
		const fallback = accounting.reads.find(
			read =>
				read.readId === event.readId &&
				read.whole &&
				read.allowed &&
				(read.operation === event.operation || isWithinOperation(read.operation, event.operation, parents)),
		);
		const begin =
			fallback &&
			events.find(
				candidate =>
					candidate.kind === "storage" &&
					candidate.readId === fallback.readId &&
					candidate.point === "begin" &&
					candidate.order > event.order,
			);
		const end =
			begin &&
			events.find(
				candidate =>
					candidate.kind === "storage" &&
					candidate.readId === fallback!.readId &&
					candidate.point === "end" &&
					candidate.order > begin.order,
			);
		if (!fallback || !begin || !end) fail("stream-mismatch-unanswered", event);
	}
	return failures;
}

export interface ReplayStopEvaluationInput extends ReplayVerdictInput {
	stop: number;
}

export interface ReplayStopReceipt {
	version: 1;
	stop: number;
	purpose: ReplayManifest["purpose"];
	sourceDigest: string;
	manifestDigest: string;
	/** The run's control and the trees it ran, the same in every receipt of the run. */
	run: ReplayRunIdentity;
	partialEventDigest: string | null;
	fullEventDigest: string | null;
	partialProcess: number | null;
	fullProcess: number | null;
	wholeSessionRead: boolean;
	/** The accounting causes of the stop's refused reads (either way) and of its partial way's counted whole reads. */
	readCauses: { refused: string[]; whole: string[] };
	/** The calls (`read:<readId>`) of the partial way's counted whole reads, which a whole-read rate names. */
	wholeCalls: string[];
	/** What each storage call or statement the stop's failures name did, which a control receipt checks. */
	calls: ReplayCallEvidence[];
	compared: boolean;
	compactionVerified: boolean;
	/**
	 * Where the stop's compaction proof matched its digests: how many memory transcript items of the partial way's
	 * record hold a proof, and each failure the proof gave, which a control receipt checks.
	 */
	proof: { proved: number | null; failures: Pick<ReplayFailure, "code" | "way" | "path" | "entries">[] } | null;
	/**
	 * The partial way's accounting, which the stop's compaction proof checks: the stop it accounted, and each of its
	 * failures as the stop's failures carry it, which a control receipt checks.
	 */
	accounting: { stop: number; failures: Pick<ReplayFailure, "code" | "call">[] } | null;
	/**
	 * The partial way's append and the history loads among its counted whole reads, which a control receipt checks:
	 * whether a read of the append streamed the held position, where its first operation began, where each of its
	 * storage reads began, each load's call, begin and the reducer whose typed error caused it, and the readers' points:
	 * where the open settled (the RPC startup's end) and where the turn's first model request went.
	 */
	append: {
		streamed: boolean;
		began: number | null;
		reads: number[];
		loads: { call: string; began: number; reducer: string | null }[];
		openEnd: number | null;
		firstRequest: number | null;
	} | null;
	failures: ReplayFailure[];
	report: object[];
	receiptDigest: string;
}

export interface ReplayReceiptInput {
	manifest: ReplayManifest;
	receipts: readonly ReplayStopReceipt[];
	markerDecisionAttestation?: MarkerDecisionAttestation;
	/** For a control run: the receipts of its stops from a run with the switch off. */
	baselineReceipts?: readonly ReplayStopReceipt[];
	/** The generated five-day session's receipt (rv3-size.test.ts) of the same trees and control. */
	generatedReceipt?: ReplayGeneratedSizeReceipt;
}

export interface MarkerDecisionAttestation {
	sourceSha256: string;
	workSha256: string;
	markerBytes: number;
	totalBytes: number;
	decisionRef: string;
	approved: true;
}

function receiptDigest(receipt: Omit<ReplayStopReceipt, "receiptDigest">): string {
	return sha256(JSON.stringify(receipt));
}

export async function evaluateReplayStop(input: ReplayStopEvaluationInput): Promise<ReplayStopReceipt> {
	const { manifest, runs, compactions } = input;
	const stop = manifest.stops.find(item => item.k === input.stop);
	const failures: ReplayFailure[] = [];
	const partial = runs.filter(run => run.result.stop === input.stop && run.result.way === "partial");
	const full = runs.filter(run => run.result.stop === input.stop && run.result.way === "full");
	const compared = manifest.comparisonStops.includes(input.stop);
	const processSmoke = manifest.purpose === "smoke" && manifest.smokeStage === "process";
	if (
		processSmoke &&
		(compactions.length > 0 ||
			runs.some(run => run.events.some(event => event.kind === "compaction" || event.phase === "compaction")))
	)
		failures.push({ code: "process-smoke-compaction-unexpected", stop: input.stop });
	if (!stop?.eligible) failures.push({ code: "run-stop-ineligible", stop: input.stop });
	if (partial.length !== 1) failures.push({ code: "partial-run-missing-or-duplicate", stop: input.stop });
	if ((compared && full.length !== 1) || (!compared && full.length !== 0))
		failures.push({ code: "comparison-run-missing-or-duplicate", stop: input.stop });
	const processIds = new Set<number>();
	let wholeSessionRead = false;
	const refused = new Set<string>();
	const whole = new Set<string>();
	const wholeCalls = new Set<string>();
	let append: ReplayStopReceipt["append"] = null;
	for (const run of runs) {
		if (run.result.stop !== input.stop) {
			failures.push({ code: "evaluation-stop-mismatch", stop: input.stop });
			continue;
		}
		if (processIds.has(run.result.process))
			failures.push({ code: "process-reused", stop: input.stop, way: run.result.way });
		processIds.add(run.result.process);
		if (stop) failures.push(...(await verifyRun(manifest, stop, run)));
		for (const read of run.accounting.reads) if (!read.allowed) refused.add(read.cause);
		const idleOrder =
			run.events.find(
				event => event.kind === "status" && event.name === "retain-idle" && event.ok && event.count === 0,
			)?.order ?? Infinity;
		const countedReads = run.accounting.reads.filter(read => {
			const event =
				read.readId < 0
					? run.events.find(item => item.order === -read.readId)
					: run.events.find(
							item => item.kind === "storage" && item.readId === read.readId && item.point === "begin",
						);
			return !event || (event.phase !== "compaction" && event.order <= idleOrder);
		});
		if (run.result.way !== "partial") continue;
		for (const read of countedReads)
			if (read.whole) {
				whole.add(read.cause);
				wholeCalls.add(`read:${read.readId}`);
			}
		if (run.accounting.wholeSessionRead && !run.accounting.reads.some(read => read.whole))
			whole.add("accounting-whole-session-read");
		if (
			run.events.some(
				event =>
					event.order <= idleOrder &&
					event.phase !== "compaction" &&
					event.kind === "load" &&
					event.point === "join",
			)
		)
			whole.add("load-join");
		if (
			whole.size > 0 ||
			run.events.some(
				event =>
					event.order <= idleOrder &&
					event.phase !== "compaction" &&
					((event.kind === "open" && event.path === "full") || (event.kind === "load" && event.point === "begin")),
			)
		)
			wholeSessionRead = true;
		if (partial.length !== 1) continue;
		let parents: ReadonlyMap<number, number>;
		try {
			parents = operationParents(run.events);
		} catch {
			continue;
		}
		const { operations, reads } = appendStorage(run.events, parents);
		append = {
			streamed: Object.hasOwn(appendReadCauses(reads, run.accounting), "position-stream"),
			began:
				run.events.find(
					event => event.kind === "operation" && event.point === "begin" && operations.includes(event.operation),
				)?.order ?? null,
			reads: reads.flatMap(event => (event.point === "begin" ? [event.order] : [])),
			loads: countedReads.flatMap(read => {
				const event =
					read.whole && read.readId < 0 ? run.events.find(item => item.order === -read.readId) : undefined;
				if (event?.kind !== "load" || event.point !== "begin") return [];
				const thrown = run.events.find(item => item.kind === "throw" && item.errorId === event.causeErrorId);
				const reducer = thrown?.kind === "throw" ? (thrown.reducer ?? null) : null;
				return [{ call: `read:${read.readId}`, began: event.order, reducer }];
			}),
			openEnd:
				run.events.find(event => event.kind === "status" && event.name === "startup-complete" && event.ok)?.order ??
				null,
			firstRequest:
				run.events.find(
					event =>
						event.kind === "request" && event.service === "model" && event.turnOwned && event.point === "sent",
				)?.order ?? null,
		};
	}
	const proof = compactions.filter(item => item.stop === input.stop);
	let compactionVerified = false;
	let proofEvidence: ReplayStopReceipt["proof"] = null;
	if (compared && stop && partial.length === 1 && full.length === 1) {
		// A `control-reader` consequent declares that the control's fault leaves its reducer's reader unanswered.
		const spec: ReplayControlSpec | undefined = isReplayControl(input.run.control)
			? REPLAY_CONTROLS[input.run.control]
			: undefined;
		const omitted = spec?.consequent.some(item => item.on === "control-reader") ? spec.reducer : undefined;
		failures.push(...(await compareReplayRuns({ manifest, stop, partial: partial[0]!, full: full[0]!, omitted })));
		if (processSmoke) {
			compactionVerified = false;
		} else if (
			proof.length !== 1 ||
			!proof[0]?.entryFile ||
			!proof[0]?.recordFile ||
			!proof[0]?.entryDigest ||
			!proof[0]?.recordDigest
		)
			failures.push({ code: "compaction-proof-missing", stop: input.stop });
		else {
			const item = proof[0]!;
			try {
				const record =
					sha256(await confinedSnapshot(item.entryFile!, manifest.runDir)) === item.entryDigest
						? await confinedSnapshot(item.recordFile!, manifest.runDir)
						: undefined;
				if (!record || sha256(record) !== item.recordDigest)
					failures.push({ code: "compaction-proof-digest-mismatch", stop: input.stop });
				else {
					compactionVerified = item.failures.length === 0;
					proofEvidence = {
						proved: provedItems(record),
						failures: item.failures.map(failure => ({
							code: failure.code,
							way: failure.way,
							path: failure.path,
							...(failure.entries && { entries: failure.entries }),
						})),
					};
				}
			} catch {
				failures.push({ code: "compaction-proof-snapshot-invalid", stop: input.stop });
			}
		}
	}
	for (const item of compactions) {
		if (item.stop !== input.stop) failures.push({ code: "evaluation-proof-stop-mismatch", stop: input.stop });
		for (const failure of item.failures) failures.push(externalFailure(failure, "compaction-failure", item.stop));
	}
	const localVerdict: ReplayVerdict = {
		status: failures.length ? "fail" : "pass",
		failures,
		eligibleCompactions: stop?.eligible ? 1 : 0,
		wholeReadCompactions: wholeSessionRead ? 1 : 0,
		comparisonStops: compared ? [input.stop] : [],
	};
	const receipt: Omit<ReplayStopReceipt, "receiptDigest"> = {
		version: 1,
		stop: input.stop,
		purpose: manifest.purpose,
		sourceDigest: manifest.source.sha256,
		manifestDigest: sha256(JSON.stringify(manifest)),
		run: input.run,
		partialEventDigest: partial.length === 1 ? sha256(JSON.stringify(partial[0]!.events)) : null,
		fullEventDigest: full.length === 1 ? sha256(JSON.stringify(full[0]!.events)) : null,
		partialProcess: partial.length === 1 ? partial[0]!.result.process : null,
		fullProcess: full.length === 1 ? full[0]!.result.process : null,
		wholeSessionRead,
		readCauses: { refused: [...refused].sort(), whole: [...whole].sort() },
		wholeCalls: [...wholeCalls].sort(),
		calls: runs.flatMap(run => callEvidence(run, failures)),
		compared: compared && partial.length === 1 && full.length === 1,
		compactionVerified,
		proof: proofEvidence,
		accounting:
			partial.length === 1
				? {
						stop: partial[0]!.accounting.stop,
						failures: accountingFailures(partial[0]!, input.stop).map(failure => ({
							code: failure.code,
							call: failure.call,
						})),
					}
				: null,
		append,
		failures,
		report: reportForReplay({ manifest, runs, compactions }, localVerdict).filter(
			row => Reflect.get(row, "kind") !== "verdict" && Reflect.get(row, "kind") !== "record",
		),
	};
	return { ...receipt, receiptDigest: receiptDigest(receipt) };
}

/** What each call `failures` name in `run`'s way did: what a storage call yielded and its statements, the parts returned. */
function callEvidence(run: ReplayVerdictRun, failures: readonly ReplayFailure[]): ReplayCallEvidence[] {
	const way = run.result.way;
	const calls = new Set(
		failures.flatMap(failure => (failure.way === way && failure.call !== undefined ? [failure.call] : [])),
	);
	return [...calls].sort().map(call => {
		const read = /^read:(-?\d+)$/.exec(call);
		const statement = /^statement:(\d+)\.(\d+)$/.exec(call);
		const ofCall = (event: ReplayEvent): boolean =>
			read
				? (event.kind === "storage" || event.kind === "database") && event.readId === Number(read[1])
				: event.kind === "database" &&
					event.readId === undefined &&
					event.connection === Number(statement?.[1]) &&
					event.execution === Number(statement?.[2]);
		const events = run.events.filter(ofCall);
		return {
			way,
			call,
			yielded: events.flatMap(event =>
				event.kind === "storage" && event.point === "yield" && event.returned ? [event.returned] : [],
			),
			statements: events.filter(event => event.kind === "database" && event.point === "statement").length,
			parts: events.flatMap(event =>
				event.kind === "database" && event.point === "row"
					? (event.payloads ?? []).map(payload => ({
							partStart: event.partStart ?? payload.range.start,
							partStoredBytes: event.partStoredBytes ?? payload.range.bytes,
							range: payload.range,
						}))
					: [],
			),
		};
	});
}

export function verdictForReceipts(input: ReplayReceiptInput): ReplayVerdict {
	const { manifest, receipts } = input;
	const failures: ReplayFailure[] = [];
	const eligible = manifest.stops.filter(stop => stop.eligible);
	const comparisons = [...manifest.comparisonStops];
	try {
		const scope: unknown = JSON.parse(manifest.scope);
		if (
			!Array.isArray(scope) ||
			scope[0] !== "hindsight" ||
			!Array.isArray(scope[3]) ||
			!scope[3].includes("project:legion")
		)
			failures.push({ code: "manifest-scope-invalid", stop: -1 });
	} catch {
		failures.push({ code: "manifest-scope-invalid", stop: -1 });
	}
	if (eligible.length === 0) failures.push({ code: "eligible-stops-empty", stop: -1 });
	if (
		new Set(manifest.stops.map(stop => stop.k)).size !== manifest.stops.length ||
		new Set(comparisons).size !== comparisons.length
	)
		failures.push({ code: "manifest-stop-duplicate", stop: -1 });
	if (manifest.purpose !== "smoke" && manifest.purpose !== "acceptance")
		failures.push({ code: "manifest-purpose-invalid", stop: -1 });
	if (
		(manifest.purpose === "acceptance" && manifest.smokeStage !== undefined) ||
		(manifest.purpose === "smoke" && manifest.smokeStage !== "process" && manifest.smokeStage !== "compaction")
	)
		failures.push({ code: "manifest-smoke-stage-invalid", stop: -1 });
	if (
		manifest.purpose === "acceptance" &&
		(comparisons.length !== 10 ||
			eligible.length < 10 ||
			!eligible.some(stop => comparisons.includes(stop.k) && stop.cards > 0))
	)
		failures.push({ code: "acceptance-comparisons-incomplete", stop: -1 });
	if (manifest.purpose === "acceptance") {
		const overlay = manifest.replayOverlay;
		const compared = manifest.stops.filter(stop => comparisons.includes(stop.k));
		// The recorded provider's catalog answer is the recorded model's own row: a digest for other bytes is refused.
		const catalogsMatch = compared.every(
			stop => overlay?.modelsDevCatalogs[replayModelKey(stop.model)] === sha256(replayModelsDevCatalog(stop.model)),
		);
		if (!overlay || overlay.reason.trim() === "" || !catalogsMatch)
			failures.push({ code: "replay-overlay-missing", stop: -1 });
	}
	if (
		manifest.purpose === "smoke" &&
		(eligible.length !== 1 || comparisons.length !== 1 || comparisons[0] !== eligible[0]?.k)
	)
		failures.push({ code: "smoke-comparison-incomplete", stop: -1 });
	if (!/^[0-9a-f]{64}$/.test(manifest.source.sha256) || !/^[0-9a-f]{64}$/.test(manifest.work.sha256))
		failures.push({ code: "manifest-digest-invalid", stop: -1 });
	if (
		!Number.isSafeInteger(manifest.source.bytes) ||
		manifest.source.bytes <= 0 ||
		!Number.isSafeInteger(manifest.markerBytes) ||
		manifest.markerBytes < 0 ||
		manifest.largestMarkerBytes > manifest.markerBytes
	)
		failures.push({ code: "manifest-byte-count-invalid", stop: -1 });
	for (const stop of manifest.stops) {
		if ((stop.eligible && stop.exclusion !== null) || (!stop.eligible && stop.exclusion === null))
			failures.push({ code: "manifest-eligibility-invalid", stop: stop.k });
		if (stop.comparison !== comparisons.includes(stop.k) || (stop.comparison && !stop.eligible))
			failures.push({ code: "manifest-comparison-invalid", stop: stop.k });
		if (stop.recordBytes <= 0 || stop.recordBytes > RESUME_RECORD_MAX_BYTES || stop.idSetBytes <= 0)
			failures.push({ code: "manifest-record-invalid", stop: stop.k });
		// The stop's model is the descriptor of the message that served the turn before its compaction, as the build recorded it.
		if (
			stop.modelSource.selector !== `${stop.model.provider}/${stop.model.id}` ||
			stop.modelSource.descriptorSha256 !== sha256(JSON.stringify(stop.model))
		)
			failures.push({ code: "manifest-model-source-invalid", stop: stop.k });
	}
	if (Object.values(manifest.exactRefusals).some(count => count !== 0))
		failures.push({ code: "record-exact-refusal", stop: -1 });
	// The ten stops are the check's choice, worked out again from the manifest's stops and recorded user messages.
	if (manifest.purpose === "acceptance") {
		let chosen: ReplayStop[] | undefined;
		try {
			chosen = selectReplayStops(manifest.stops, manifest.userEntryIndexes);
		} catch {
			chosen = undefined;
		}
		if (
			!chosen ||
			chosen.some(
				(stop, index) =>
					stop.comparison !== manifest.stops[index]!.comparison ||
					JSON.stringify(stop.selectionReasons) !== JSON.stringify(manifest.stops[index]!.selectionReasons),
			)
		)
			failures.push({ code: "stop-selection-mismatch", stop: -1 });
	}
	// Every receipt of a run records the same run: its control, its development subset and the trees it ran.
	const run = receipts[0]?.run;
	const subset = run?.developmentSubset ?? null;
	const spec: ReplayControlSpec | undefined =
		run && run.control !== "" && isReplayControl(run.control) ? REPLAY_CONTROLS[run.control] : undefined;
	if (run && run.control !== "" && !spec) failures.push({ code: "control-unknown", stop: -1 });
	if (run)
		for (const [name, tree] of Object.entries(run.trees)) {
			const planted =
				(spec?.mechanism === "legion-commit" && name === "legion") ||
				(spec?.mechanism === "fork-commit" && name === "fork")
					? run.control
					: null;
			if (planted !== null && tree.control?.name !== planted)
				failures.push({ code: "control-commit-missing", stop: -1, path: `/trees/${name}` });
			if (tree.control !== null && tree.control.name !== planted)
				failures.push({ code: "control-commit-unexpected", stop: -1, path: `/trees/${name}` });
			// A control run, like a final one, runs clean trees; its changed tree is exactly its patch on its base.
			if (spec && (tree.commit === null || !tree.clean))
				failures.push({ code: "control-tree-unclean", stop: -1, path: `/trees/${name}` });
			if (planted !== null && tree.control?.name === planted && tree.control.patch !== "verified")
				failures.push({ code: "control-patch-unverified", stop: -1, path: `/trees/${name}` });
		}
	// The generated five-day session's records come from the same trees and the same reducers as the replayed ones.
	if (input.generatedReceipt) failures.push(...generatedFailures(input.generatedReceipt, manifest, run, spec));
	else if ((manifest.purpose === "acceptance" && subset === null) || spec?.mechanism === "legion-commit")
		failures.push({ code: "generated-receipt-missing", stop: -1 });
	// A final run replays every eligible stop with no control, on trees clean at the commits its receipts record.
	if (manifest.purpose === "acceptance" && subset === null) {
		if (!run) failures.push({ code: "acceptance-run-identity-missing", stop: -1 });
		else {
			if (run.control !== "") failures.push({ code: "acceptance-control-set", stop: -1 });
			if (run.diagnose) failures.push({ code: "acceptance-diagnose-set", stop: -1 });
			for (const [name, tree] of Object.entries(run.trees))
				if (tree.commit === null || !tree.clean)
					failures.push({ code: "acceptance-tree-unclean", stop: -1, path: `/trees/${name}` });
		}
	}
	const wholeStops = new Set<number>();
	const seen = new Set<number>();
	const processIds = new Set<number>();
	const manifestDigest = sha256(JSON.stringify(manifest));
	for (const receipt of receipts) {
		const { receiptDigest: digest, ...body } = receipt;
		const stop = eligible.find(item => item.k === receipt.stop);
		if (
			receipt.version !== 1 ||
			receipt.manifestDigest !== manifestDigest ||
			receipt.sourceDigest !== manifest.source.sha256 ||
			receipt.purpose !== manifest.purpose ||
			digest !== receiptDigest(body) ||
			!/^[0-9a-f]{64}$/.test(receipt.partialEventDigest ?? "") ||
			(receipt.compared && !/^[0-9a-f]{64}$/.test(receipt.fullEventDigest ?? ""))
		) {
			failures.push({ code: "receipt-binding-invalid", stop: receipt.stop });
			continue;
		}
		if (JSON.stringify(receipt.run) !== JSON.stringify(run)) {
			failures.push({ code: "receipt-run-mismatch", stop: receipt.stop });
			continue;
		}
		if (!stop || seen.has(receipt.stop)) {
			failures.push({ code: "receipt-stop-invalid-or-duplicate", stop: receipt.stop });
			continue;
		}
		seen.add(receipt.stop);
		const processSmoke = manifest.purpose === "smoke" && manifest.smokeStage === "process";
		if (
			receipt.compared !== comparisons.includes(receipt.stop) ||
			(comparisons.includes(receipt.stop) && !processSmoke && !receipt.compactionVerified) ||
			(processSmoke && receipt.compactionVerified)
		)
			failures.push({ code: "receipt-comparison-incomplete", stop: receipt.stop });
		for (const processId of [receipt.partialProcess, receipt.fullProcess]) {
			if (processId === null) continue;
			if (processIds.has(processId)) failures.push({ code: "process-reused", stop: receipt.stop });
			processIds.add(processId);
		}
		failures.push(...receipt.failures);
		if (receipt.wholeSessionRead) wholeStops.add(receipt.stop);
	}
	// Each stop a control replays is one its text needs.
	for (const k of seen) {
		const stop = eligible.find(item => item.k === k)!;
		const suits = (spec?.stops ?? []).every(need =>
			need === "comparison"
				? stop.comparison
				: need === "held-position-before-cut"
					? stop.selectionReasons.includes("held-position-before-cut")
					: stop.eligible,
		);
		if (!suits) failures.push({ code: "control-stop-unsuitable", stop: k });
	}
	// A control run replays the stops it names; their whole reads are rated among them.
	const controlSubset = spec && subset ? subset : null;
	for (const stop of eligible)
		if (!seen.has(stop.k) && (!controlSubset || controlSubset.includes(stop.k)))
			failures.push({ code: "stop-receipt-missing", stop: stop.k });
	if (wholeStops.size * 20 > (controlSubset ? seen.size : eligible.length))
		failures.push({ code: "whole-read-rate", stop: -1 });
	const attestation = input.markerDecisionAttestation;
	const approved =
		attestation?.approved === true &&
		attestation.sourceSha256 === manifest.source.sha256 &&
		attestation.workSha256 === manifest.work.sha256 &&
		attestation.markerBytes === manifest.markerBytes &&
		attestation.totalBytes === manifest.source.bytes &&
		/^dispatch:\/\/[A-Z][A-Z0-9]*-\d+\/comment\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
			attestation.decisionRef,
		);
	if (attestation && !approved) failures.push({ code: "marker-decision-attestation-invalid", stop: -1 });
	const decisionRequired = manifest.markerBytes * 100 > manifest.source.bytes && !approved;
	// Each code of a control run must come from the switch: the same stop, with the switch off, passed every gate. That
	// run ran the control run's trees, except a scratch-copy control's changed tree, which it ran at the commit the
	// control commit was made on: the tree a final run records.
	const planted = spec?.mechanism === "legion-commit" ? "legion" : spec?.mechanism === "fork-commit" ? "fork" : null;
	const baselineOf = (stop: number): ReplayStopReceipt | undefined =>
		(input.baselineReceipts ?? []).find(baseline => {
			const { receiptDigest: digest, ...body } = baseline;
			const trees = (["fork", "legion"] as const).every(name => {
				const ran = run?.trees[name];
				const off = baseline.run.trees[name];
				if (off.commit === null || !off.clean || off.control !== null) return false;
				return name === planted
					? !!ran?.control?.base && off.commit === ran.control.base
					: JSON.stringify(off) === JSON.stringify(ran);
			});
			return (
				baseline.stop === stop &&
				baseline.sourceDigest === manifest.source.sha256 &&
				baseline.purpose === manifest.purpose &&
				baseline.run.control === "" &&
				trees &&
				baseline.failures.length === 0 &&
				digest === receiptDigest(body)
			);
		});
	if (spec) for (const stop of seen) if (!baselineOf(stop)) failures.push({ code: "control-baseline-missing", stop });
	const control =
		spec && run ? controlVerdict(run.control, spec, failures, receipts, wholeStops, manifest, baselineOf) : undefined;
	if (control && control.predictedCount === 0) failures.push({ code: "control-predicted-code-missing", stop: -1 });
	else if (control && control.other.length > 0) failures.push({ code: "control-failed-other", stop: -1 });
	return {
		...(subset && { developmentSubset: subset }),
		status: failures.length ? "fail" : decisionRequired ? "decision-required" : "pass",
		failures,
		eligibleCompactions: eligible.length,
		wholeReadCompactions: wholeStops.size,
		comparisonStops: comparisons,
		...(control && { control }),
	};
}

/**
 * The generated five-day session's receipt against the run: bound by its digest, run on the run's trees with its
 * control and plugin entries, every one of its 30 compactions (one every 4 hours) holding its record within the
 * writer's cap, and its plugin reducers the head's less exactly the control's removed reducer, under the build's
 * carry rules.
 */
function generatedFailures(
	receipt: ReplayGeneratedSizeReceipt,
	manifest: ReplayManifest,
	run: ReplayRunIdentity | undefined,
	spec: ReplayControlSpec | undefined,
): ReplayFailure[] {
	const { receiptDigest: digest, ...body } = receipt;
	if (receipt.version !== 1 || digest !== sha256(JSON.stringify(body)))
		return [{ code: "generated-receipt-binding-invalid", stop: -1 }];
	const failures: ReplayFailure[] = [];
	if (
		!run ||
		receipt.trees === null ||
		JSON.stringify(receipt.trees) !== JSON.stringify(run.trees) ||
		receipt.control !== run.control ||
		JSON.stringify(receipt.pluginEntries) !== JSON.stringify(manifest.pluginEntries)
	)
		failures.push({ code: "generated-receipt-run-mismatch", stop: -1 });
	if (
		receipt.failure !== null ||
		receipt.hours !== 120 ||
		receipt.compactions !== receipt.hours / 4 ||
		receipt.held !== receipt.compactions ||
		receipt.recordBytes.length !== receipt.compactions ||
		receipt.recordBytes.some(bytes => bytes === null || bytes <= 0 || bytes > RESUME_RECORD_MAX_BYTES)
	)
		failures.push({ code: "generated-records-failed", stop: -1 });
	const removed = spec?.mechanism === "legion-commit" && spec.reducer ? [spec.reducer] : [];
	if (
		receipt.declarations === null ||
		JSON.stringify(receipt.declarations.removed) !== JSON.stringify(removed) ||
		receipt.declarations.rules !== manifest.carryRulesDigest
	)
		failures.push({ code: "generated-declarations-mismatch", stop: -1 });
	return failures;
}

/** Whether `range` lies within the union of `ranges`. */
function covered(
	range: { start: number; bytes: number },
	ranges: readonly { start: number; bytes: number }[],
): boolean {
	let at = range.start;
	for (const part of [...ranges].sort((left, right) => left.start - right.start))
		if (part.start <= at && part.start + part.bytes > at) at = part.start + part.bytes;
	return at >= range.start + range.bytes;
}

/**
 * A control run's failures, split into the control's predicted code, the consequent codes it declared that fired on a
 * call the predicted code names, and every other failure, which leaves the control uncounted. The predicted code
 * counts on the partial way, the way the switch changes; a scratch-copy control's whole-read rate counts only where
 * its fault's history load made every stop it replayed a whole-read stop, and any other predicted code of it only where
 * its own reducer names it. A consequent whole-read rate names the counted whole reads of its stops: it is on the
 * predicted call only where each of them is. A code declared for the predicted code's parts may fire on another storage
 * call of the same way, one that issued no statement of its own and yielded only bytes of the parts the predicted code's
 * statements returned. A code declared on the stop's accounting, on its proof or on the fence's history load names no
 * call: it counts only where its receipt pins what raised it. A code declared on the control's reader counts only where
 * the run's failures tie it to the reader's call that threw: the partial way's `reader-missing` of that reader whose
 * operation is that of the reader's own unanswered throw at the stop; and, at a stop holding that failure, the
 * comparison's parity failure naming a call of the reader that it took out of the full way's readers, or a failure of
 * a pair it made in order at or after the first such call. A control whose fault fires at each stop it replays counts
 * only where each of them holds its predicted code; each that does not is among its other failures as
 * `control-predicted-code-missing`.
 */
function controlVerdict(
	name: string,
	spec: ReplayControlSpec,
	failures: readonly ReplayFailure[],
	receipts: readonly ReplayStopReceipt[],
	wholeStops: ReadonlySet<number>,
	manifest: ReplayManifest,
	baselineOf: (stop: number) => ReplayStopReceipt | undefined,
): ReplayControlVerdict {
	// A harness self-check's predicted code may name no way; a control's counts on the partial way the switch changes,
	// and a scratch-copy control's only where it names the reducer the control removed.
	const own = sha256(spec.reducer ?? "");
	const onWay = (failure: ReplayFailure): boolean => spec.harnessCheck === true || failure.way === "partial";
	const predicted = failures.filter(
		failure => failure.code === spec.predicted && onWay(failure) && failure.call !== undefined,
	);
	const onPredicted = (stop: number, way: string | undefined, call: string | undefined): boolean =>
		call !== undefined && predicted.some(item => item.stop === stop && item.way === way && item.call === call);
	const evidence = (stop: number, way: string | undefined, call: string | undefined) =>
		receipts.find(receipt => receipt.stop === stop)?.calls.find(item => item.way === way && item.call === call);
	const sameCall = (failure: ReplayFailure): boolean =>
		failure.code === "whole-read-rate"
			? [...wholeStops].every(stop => {
					const calls = receipts.find(receipt => receipt.stop === stop)?.wholeCalls ?? [];
					return calls.length > 0 && calls.every(call => onPredicted(stop, "partial", call));
				})
			: onPredicted(failure.stop, failure.way, failure.call);
	const inPredictedParts = (failure: ReplayFailure): boolean => {
		const own = evidence(failure.stop, failure.way, failure.call);
		if (!own || own.statements > 0 || own.yielded.length === 0) return false;
		const parts = predicted
			.filter(item => item.stop === failure.stop && item.way === failure.way)
			.flatMap(item => evidence(item.stop, item.way, item.call)?.parts.map(part => part.range) ?? []);
		return own.yielded.every(range => covered(range, parts));
	};
	/** Whether `failure` is a declared code that counts on its own call: the predicted call, or the predicted parts. */
	const onCall = (failure: ReplayFailure): boolean => {
		const declared = spec.consequent.find(item => item.code === failure.code);
		return !!declared && (sameCall(failure) || (declared.on === "predicted-parts" && inPredictedParts(failure)));
	};
	// The compaction proof fails when the partial way's accounting is of another stop or holds any failure: here it is
	// of the stop, and each of its failures is the predicted code or a declared code that counts on its call.
	const onAccounting = (failure: ReplayFailure): boolean => {
		const accounting = receipts.find(item => item.stop === failure.stop)?.accounting;
		return (
			failure.way === "partial" &&
			spec.consequent.some(item => item.code === failure.code && item.on === "accounting-stop") &&
			!!accounting &&
			accounting.stop === failure.stop &&
			accounting.failures.length > 0 &&
			accounting.failures.every(
				item => item.code === spec.predicted || onCall({ ...item, stop: failure.stop, way: "partial" }),
			)
		);
	};
	// The stop compared both ways outside a process smoke, its proof was found, matched its digests and was read, and
	// the proof failed only by the control's fault: by the predicted code on the partial way once for each item with a
	// proof and never on the full way, or by one `compaction-accounting-failed` of the partial way that counts. Only
	// then does an unverified compaction come from the control's fault.
	const onProof = (failure: ReplayFailure): boolean => {
		const receipt = receipts.find(item => item.stop === failure.stop);
		if (!receipt?.proof) return false;
		const { proved, failures: found } = receipt.proof;
		const unread = [
			"compaction-proof-missing",
			"compaction-proof-digest-mismatch",
			"compaction-proof-snapshot-invalid",
		];
		if (
			!manifest.comparisonStops.includes(failure.stop) ||
			(manifest.purpose === "smoke" && manifest.smokeStage === "process") ||
			!receipt.compared ||
			receipt.failures.some(item => unread.includes(item.code)) ||
			found.length === 0
		)
			return false;
		const recomputed = found.filter(item => item.code === spec.predicted);
		const accounted = found.filter(item => item.code === "compaction-accounting-failed");
		return (
			recomputed.length + accounted.length === found.length &&
			(recomputed.length === 0 ||
				(recomputed.length === proved &&
					new Set(recomputed.map(item => item.path)).size === proved &&
					recomputed.every(item => item.way === "partial"))) &&
			(accounted.length === 0 || (accounted.length === 1 && onAccounting({ ...accounted[0]!, stop: failure.stop })))
		);
	};
	// The stop's counted whole reads hold a history load the control's reducer's typed error caused, begun before the
	// turn's append, which made no storage read after the load began; the same stop with the switch off streamed its
	// append from storage.
	const onFenceLoad = (failure: ReplayFailure): boolean => {
		const receipt = receipts.find(item => item.stop === failure.stop);
		const append = receipt?.append;
		if (failure.way !== "partial" || !receipt || !append || append.began === null || !wholeStops.has(failure.stop))
			return false;
		const appended = append.began;
		return (
			append.loads.some(
				load =>
					load.reducer === spec.reducer &&
					receipt.wholeCalls.includes(load.call) &&
					load.began < appended &&
					append.reads.every(order => order < load.began),
			) && baselineOf(failure.stop)?.append?.streamed === true
		);
	};
	// Each stop the run replayed is a whole-read stop whose counted whole reads hold the history load the control's
	// reducer's typed error caused at the point the check places that reducer's reader (the open, before it settles; or
	// the turn's first request, after the open settled and before that request went), and the same stop with the
	// switch off read nothing whole.
	const tiedWholeRate = (): boolean =>
		spec.reducer !== undefined &&
		spec.readerPoint !== undefined &&
		receipts.length > 0 &&
		receipts.every(receipt => {
			const append = receipt.append;
			if (!append || append.openEnd === null || !wholeStops.has(receipt.stop)) return false;
			const openEnd = append.openEnd;
			const firstRequest = append.firstRequest;
			return (
				append.loads.some(
					load =>
						load.reducer === spec.reducer &&
						receipt.wholeCalls.includes(load.call) &&
						(spec.readerPoint === "open"
							? load.began < openEnd
							: firstRequest !== null && load.began > openEnd && load.began < firstRequest),
				) && baselineOf(receipt.stop)?.wholeSessionRead === false
			);
		});
	const readerMissing = (failure: ReplayFailure): boolean =>
		failure.code === "reader-missing" &&
		failure.way === "partial" &&
		failure.digest === own &&
		failures.some(
			item =>
				item.code === "throw-unanswered" &&
				item.stop === failure.stop &&
				item.way === "partial" &&
				item.digest === own &&
				item.operation === failure.operation,
		);
	const omittedAt = (failure: ReplayFailure): number | undefined =>
		failure.code === "reader-parity-mismatch" &&
		failure.pair?.partial === null &&
		failure.pair.full.reader === spec.reducer
			? failure.pair.full.index
			: undefined;
	// The comparison's pairing in order shifts each pair at or after the first full-way call of the reader that it took
	// out; the pairs before it, and those it made again without those calls, it compares as it does a run's with no
	// control.
	const displaced = (failure: ReplayFailure): boolean => {
		const pair = failure.pair;
		if (!pair?.partial || pair.partial.index !== pair.full.index) return false;
		const at = pair.full.index;
		return failures.some(item => {
			const omitted = item.stop === failure.stop ? omittedAt(item) : undefined;
			return omitted !== undefined && omitted <= at;
		});
	};
	const onControlReader = (failure: ReplayFailure): boolean =>
		failure.code === "reader-missing"
			? readerMissing(failure)
			: failure.way === undefined &&
				(omittedAt(failure) !== undefined || displaced(failure)) &&
				failures.some(item => item.stop === failure.stop && readerMissing(item));
	const verdict: ReplayControlVerdict = {
		name,
		predicted: spec.predicted,
		predictedCount: 0,
		consequent: {},
		other: [],
		counted: false,
	};
	const shown = new Set<number>();
	for (const failure of failures) {
		const declared = spec.consequent.find(item => item.code === failure.code);
		if (
			failure.code === spec.predicted &&
			(failure.code === "whole-read-rate"
				? failure.way === undefined && tiedWholeRate()
				: onWay(failure) && (spec.mechanism !== "legion-commit" || failure.digest === own))
		) {
			verdict.predictedCount++;
			shown.add(failure.stop);
		} else if (
			declared &&
			(onCall(failure) ||
				(declared.on === "accounting-stop" && onAccounting(failure)) ||
				(declared.on === "stop-proof" && onProof(failure)) ||
				(declared.on === "fence-load" && onFenceLoad(failure)) ||
				(declared.on === "control-reader" && onControlReader(failure)))
		)
			verdict.consequent[failure.code] = (verdict.consequent[failure.code] ?? 0) + 1;
		else verdict.other.push(failure);
	}
	if (spec.eachStop)
		for (const stop of new Set(receipts.map(receipt => receipt.stop)))
			if (!shown.has(stop)) verdict.other.push({ code: "control-predicted-code-missing", stop });
	verdict.counted = verdict.predictedCount > 0 && verdict.other.length === 0;
	return verdict;
}

export async function verdictForReplay(input: ReplayVerdictInput): Promise<ReplayVerdict> {
	const stops = new Set([
		...input.manifest.stops.filter(stop => stop.eligible).map(stop => stop.k),
		...input.runs.map(run => run.result.stop),
	]);
	const receipts: ReplayStopReceipt[] = [];
	for (const stop of stops)
		receipts.push(
			await evaluateReplayStop({
				manifest: input.manifest,
				stop,
				runs: input.runs.filter(run => run.result.stop === stop),
				compactions: input.compactions.filter(proof => proof.stop === stop),
				run: input.run,
			}),
		);
	return verdictForReceipts({
		manifest: input.manifest,
		receipts,
		baselineReceipts: input.baselineReceipts,
		generatedReceipt: input.generatedReceipt,
	});
}

export function reportForReplay(input: Omit<ReplayVerdictInput, "run">, verdict: ReplayVerdict): object[] {
	const rows: object[] = [
		{
			purpose: input.manifest.purpose,
			smokeStage: input.manifest.smokeStage,
			qualifying: input.manifest.purpose === "acceptance" && verdict.status === "pass",
			kind: "verdict",
			status: verdict.status,
			failures: verdict.failures.length,
			eligibleCompactions: verdict.eligibleCompactions,
			wholeReadCompactions: verdict.wholeReadCompactions,
			comparisonStops: verdict.comparisonStops,
			digest: sha256(JSON.stringify(verdict)),
			markerBytes: input.manifest.markerBytes,
			largestMarkerBytes: input.manifest.largestMarkerBytes,
			sessionBytes: input.manifest.source.bytes,
			markerDecisionRequired:
				input.manifest.markerBytes * 100 > input.manifest.source.bytes && verdict.status === "decision-required",
			control: verdict.control
				? {
						name: verdict.control.name,
						predicted: verdict.control.predicted,
						predictedCount: verdict.control.predictedCount,
						consequent: verdict.control.consequent,
						other: verdict.control.other.length,
						counted: verdict.control.counted,
					}
				: null,
		},
	];
	for (const stop of input.manifest.stops)
		rows.push({
			kind: "record",
			stop: stop.k,
			eligible: stop.eligible,
			exclusionDigest: stop.exclusion === null ? null : sha256(stop.exclusion),
			recordBytes: stop.recordBytes,
			idSetBytes: stop.idSetBytes,
			cardTimesBytes: stop.cardTimesBytes,
			cutStart: stop.cut.start,
			cutBytes: stop.cut.bytes,
			resumeAt: stop.resumeAt,
			cooldownMovedFrom: stop.cooldownMovedFrom,
		});
	for (const run of input.runs) {
		rows.push({
			kind: "process",
			process: run.result.process,
			stop: run.result.stop,
			way: run.result.way,
			completed: run.result.completed,
			exitCode: run.result.exitCode,
			timedOut: run.result.timedOut,
			clockOriginEpochMs: run.result.clockOriginEpochMs ?? null,
			signalDigest: run.result.signal === null ? null : sha256(run.result.signal),
			databaseDropped: run.result.databaseDropped,
			yieldedBytes: run.accounting.yieldedBytes,
			databasePayloadBytes: run.accounting.databasePayloadBytes,
			databasePartFetches: run.accounting.databasePartFetches,
			databaseSessionFetches: run.accounting.databaseSessionFetches,
			databaseMetadataRows: run.accounting.databaseMetadataRows,
			boundaryBytes: run.accounting.boundaryBytes,
			blobFetches: run.accounting.blobFetches.map(blob => ({
				digest: blob.digest,
				bytes: blob.bytes,
				fetches: blob.fetches,
			})),
			compactionRecordBytes: run.result.compactionRecordSizes?.recordBytes ?? null,
			compactionIdSetBytes: run.result.compactionRecordSizes?.idSetBytes ?? null,
			compactionCardTimesBytes: run.result.compactionRecordSizes?.cardTimesBytes ?? null,
		});
		let parents: ReadonlyMap<number, number> | null = null;
		try {
			parents = operationParents(run.events);
		} catch {
			// Conflicting operation parents fail the run in its verdict; the rows then name no append and no reducers.
		}
		const append = parents === null ? null : appendStorage(run.events, parents);
		const causes = append === null ? null : appendReadCauses(append.reads, run.accounting);
		rows.push({
			kind: "append-reads",
			process: run.result.process,
			stop: run.result.stop,
			way: run.result.way,
			streamed: causes === null ? null : Object.hasOwn(causes, "position-stream"),
			reads: append === null ? null : append.reads.filter(event => event.point === "begin").length,
			bytes: append === null ? null : append.reads.reduce((sum, event) => sum + (event.returned?.bytes ?? 0), 0),
			causes,
			...(append === null || parents === null ? {} : appendFigures(run, append, parents)),
		});
		const measures = readMeasures(run, parents ?? new Map());
		for (const read of run.accounting.reads)
			rows.push({
				kind: "read",
				process: run.result.process,
				stop: run.result.stop,
				way: run.result.way,
				operation: read.operation,
				readId: read.readId,
				causeDigest: sha256(read.cause),
				exempt: read.exempt ?? null,
				whole: read.whole,
				allowed: read.allowed,
				bytes: read.bytes,
				fetches: read.fetches,
				ranges: read.ranges.map(range => ({ start: range.start, bytes: range.bytes })),
				calls: read.calls?.map(call => ({
					connection: call.connection,
					execution: call.execution,
					repeatedParts: call.repeatedParts,
				})),
				...measures.get(read.readId),
			});
		for (const link of attributeThrows(run.events, run.accounting.reads).links) {
			const event = run.events.find(item => item.order === link.eventOrder);
			rows.push({
				kind: "throw",
				process: run.result.process,
				way: run.result.way,
				...link,
				callerDigest: event?.kind === "throw" ? sha256(event.caller) : undefined,
				reasonDigest: event?.kind === "throw" ? sha256(event.reason) : undefined,
				reducerDigest: event?.kind === "throw" && event.reducer ? sha256(event.reducer) : undefined,
				entryLocationDigest:
					event?.kind === "throw" && event.entryLocation ? sha256(event.entryLocation) : undefined,
			});
		}
		for (const event of run.events) {
			if (
				event.kind !== "operation" &&
				event.kind !== "status" &&
				event.kind !== "reader" &&
				event.kind !== "claim" &&
				event.kind !== "compaction"
			)
				continue;
			rows.push({
				kind: "observation",
				process: event.process,
				stop: event.stop,
				way: event.way,
				order: event.order,
				operation: event.operation,
				phaseDigest: sha256(event.phase),
				nameDigest: sha256(
					event.kind === "operation"
						? event.name
						: event.kind === "reader"
							? event.reader
							: event.kind === "status"
								? event.name
								: event.kind,
				),
				elapsedMs: event.elapsedMs,
				rssBytes: event.rssBytes,
				count: event.kind === "status" ? event.count : undefined,
				ok: event.kind === "status" ? event.ok : undefined,
				readId: event.kind === "status" ? event.readId : undefined,
				claimId: event.kind === "claim" ? event.claimId : undefined,
				confirmed: event.kind === "claim" ? event.confirmed : undefined,
				lost: event.kind === "claim" ? event.lost : undefined,
			});
		}
	}
	for (const failure of verdict.failures)
		rows.push({
			kind: "failure",
			stop: failure.stop,
			way: failure.way,
			operation: failure.operation,
			eventOrder: failure.eventOrder,
			codeDigest: sha256(failure.code),
			pointer: failure.path,
			digest: failure.digest,
		});
	return rows;
}

export function reportForReceipts(input: ReplayReceiptInput, verdict: ReplayVerdict): object[] {
	const rows = reportForReplay({ manifest: input.manifest, runs: [], compactions: [] }, verdict);
	if (input.markerDecisionAttestation)
		rows.push({
			kind: "marker-decision",
			digest: sha256(JSON.stringify(input.markerDecisionAttestation)),
			referenceDigest: sha256(input.markerDecisionAttestation.decisionRef),
			sourceDigest: sha256(input.markerDecisionAttestation.sourceSha256),
			workDigest: sha256(input.markerDecisionAttestation.workSha256),
			markerBytes: input.markerDecisionAttestation.markerBytes,
			totalBytes: input.markerDecisionAttestation.totalBytes,
		});
	for (const receipt of input.receipts) {
		const { receiptDigest: digest, ...body } = receipt;
		if (
			digest !== receiptDigest(body) ||
			receipt.manifestDigest !== sha256(JSON.stringify(input.manifest)) ||
			receipt.sourceDigest !== input.manifest.source.sha256 ||
			receipt.purpose !== input.manifest.purpose
		)
			continue;
		rows.push({
			kind: "receipt",
			stop: receipt.stop,
			purpose: receipt.purpose,
			sourceDigest: receipt.sourceDigest,
			manifestDigest: receipt.manifestDigest,
			compared: receipt.compared,
			compactionVerified: receipt.compactionVerified,
			wholeSessionRead: receipt.wholeSessionRead,
			readCauses: receipt.readCauses,
			wholeCalls: receipt.wholeCalls,
			partialEventDigest: receipt.partialEventDigest,
			fullEventDigest: receipt.fullEventDigest,
			run: receipt.run,
			digest,
		});
		rows.push(...receipt.report);
	}
	return rows;
}

if (import.meta.main) {
	try {
		const args = process.argv.slice(2);
		const reporting = args[0] === "--report";
		const [inputFile, outputFile] = reporting ? args.slice(1) : args;
		if (!inputFile || !outputFile) throw new Error("verdict-arguments-invalid");
		const input = (await Bun.file(inputFile).json()) as ReplayVerdictInput | ReplayReceiptInput;
		const relative = path.relative(path.resolve(input.manifest.runDir), path.resolve(outputFile));
		if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
			throw new Error("verdict-output-outside-run");
		const verdict = "receipts" in input ? verdictForReceipts(input) : await verdictForReplay(input);
		if (reporting) {
			const saved: unknown = await Bun.file(outputFile).json();
			if (sha256(JSON.stringify(saved)) !== sha256(JSON.stringify(verdict)))
				throw new Error("saved-verdict-mismatch");
			const rows = "receipts" in input ? reportForReceipts(input, verdict) : reportForReplay(input, verdict);
			for (const row of rows) process.stdout.write(`${JSON.stringify(row)}\n`);
		} else {
			await Bun.write(outputFile, JSON.stringify(verdict));
			process.stdout.write(
				`${JSON.stringify({ purpose: input.manifest.purpose, qualifying: input.manifest.purpose === "acceptance" && verdict.status === "pass", status: verdict.status, failures: verdict.failures.length, eligibleCompactions: verdict.eligibleCompactions, wholeReadCompactions: verdict.wholeReadCompactions, digest: sha256(JSON.stringify(verdict)) })}\n`,
			);
		}
		process.exitCode = verdict.status === "fail" ? 1 : verdict.status === "decision-required" ? 2 : 0;
	} catch (error) {
		process.stderr.write(
			`${JSON.stringify({ code: "verdict-input-invalid", digest: sha256(error instanceof Error ? error.message : String(error)) })}\n`,
		);
		process.exitCode = 1;
	}
}
