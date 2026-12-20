import * as path from "node:path";
import { isHindsightAppendEntryData, isHindsightAppendPendingEntryData } from "../../../src/hindsight/append-entry";
import { REPLAY_ACCOUNTING_FAILURE_CODES } from "./accounting";
import { compareReplayRuns, confinedSnapshot, sha256 } from "./compare";
import type {
	ReplayAccounting,
	ReplayCompactionProof,
	ReplayEvent,
	ReplayFailure,
	ReplayManifest,
	ReplayProcessResult,
	ReplayStop,
	ReplayVerdict,
	RequestEvent,
	StorageEvent,
} from "./contracts";
import { attributeThrows, isWithinOperation, operationParents } from "./fences";
import { replayModelKey, replayModelsDevCatalog } from "./network-guard";

export interface ReplayVerdictRun {
	result: ReplayProcessResult;
	events: readonly ReplayEvent[];
	accounting: ReplayAccounting;
}
export interface ReplayVerdictInput {
	manifest: ReplayManifest;
	runs: ReplayVerdictRun[];
	compactions: readonly ReplayCompactionProof[];
}

function externalFailure(failure: ReplayFailure, code: string, stop: number): ReplayFailure {
	const known =
		code === "accounting-failure" && (REPLAY_ACCOUNTING_FAILURE_CODES as readonly string[]).includes(failure.code);
	return {
		code: known ? failure.code : code,
		stop,
		way: failure.way,
		operation: failure.operation,
		eventOrder: failure.eventOrder,
		digest: sha256(JSON.stringify(failure)),
	};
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

async function verifyRun(manifest: ReplayManifest, stop: ReplayStop, run: ReplayVerdictRun): Promise<ReplayFailure[]> {
	const { events, result, accounting } = run;
	const failures: ReplayFailure[] = [];
	const fail = (code: string, event?: ReplayEvent, digest?: string): void => {
		failures.push({
			code,
			stop: stop.k,
			way: result.way,
			operation: event?.operation,
			eventOrder: event?.order,
			digest,
		});
	};
	if (!result.completed || result.exitCode !== 0 || result.signal !== null || result.timedOut)
		fail("process-incomplete");
	if (!result.databaseDropped) fail("database-not-dropped");
	// Every way reads its stored session back after the child exits; a rewrite the observer never saw shows only there.
	if (result.storedBytes !== "matched")
		fail(result.storedBytes === "unaccounted" ? "stored-bytes-unaccounted" : "stored-bytes-unchecked");
	if (accounting.stop !== stop.k) fail("accounting-stop-mismatch");
	for (const failure of accounting.failures) failures.push(externalFailure(failure, "accounting-failure", stop.k));
	if (accounting.reads.some(read => !read.allowed)) fail("accounting-read-refused");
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
					event.name === "entry-id-collision"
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
	const requiredReaders: { name: string; phase: "open" | "turn" }[] = [
		{ name: "pi-legion.phase-stall", phase: "open" },
		{ name: "pi-envoy.answers", phase: "turn" },
		{ name: "pi-envoy.answers-takes", phase: "turn" },
	];
	if (stop.cards > 0) requiredReaders.push({ name: "pi-envoy.card-times", phase: "turn" });
	for (const reader of requiredReaders) {
		const begin = events.find(
			event =>
				event.kind === "reader" &&
				event.reader === reader.name &&
				event.point === "begin" &&
				event.phase === reader.phase &&
				event.order < firstModelOrder,
		);
		const end =
			begin &&
			events.find(
				event =>
					event.kind === "reader" &&
					event.reader === reader.name &&
					event.point === "end" &&
					event.operation === begin.operation &&
					event.phase === reader.phase &&
					event.order > begin.order &&
					event.order < firstModelOrder,
			);
		if (!begin || !end) fail("reader-missing", begin, sha256(reader.name));
	}
	const requests = events.filter((event): event is RequestEvent => event.kind === "request");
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
		let ownOperation: string | undefined;
		try {
			const body: unknown = retain.bodyFile
				? JSON.parse(new TextDecoder().decode(await confinedSnapshot(retain.bodyFile, manifest.runDir)))
				: undefined;
			const operation: unknown =
				body !== null && typeof body === "object" ? Reflect.get(body, "operation_id") : undefined;
			if (typeof operation === "string" && (claimOperations.get(operation) ?? Infinity) < retain.order)
				ownOperation = operation;
		} catch {
			fail("turn-retain-body-invalid", retain);
		}
		if (!ownOperation) fail("retain-not-current-turn", retain);
	}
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
			if (claimOperations.has(data.lastOperationCodes.map(code => String.fromCharCode(code)).join("")))
				writeMarkers++;
			else fail("turn-marker-invalid", event);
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
	)
		fail("append-stretch-not-streamed");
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
	partialEventDigest: string | null;
	fullEventDigest: string | null;
	partialProcess: number | null;
	fullProcess: number | null;
	wholeSessionRead: boolean;
	compared: boolean;
	compactionVerified: boolean;
	failures: ReplayFailure[];
	report: object[];
	receiptDigest: string;
}

export interface ReplayReceiptInput {
	manifest: ReplayManifest;
	receipts: readonly ReplayStopReceipt[];
	markerDecisionAttestation?: MarkerDecisionAttestation;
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
	for (const run of runs) {
		if (run.result.stop !== input.stop) {
			failures.push({ code: "evaluation-stop-mismatch", stop: input.stop });
			continue;
		}
		if (processIds.has(run.result.process))
			failures.push({ code: "process-reused", stop: input.stop, way: run.result.way });
		processIds.add(run.result.process);
		if (stop) failures.push(...(await verifyRun(manifest, stop, run)));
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
		if (
			run.result.way === "partial" &&
			(countedReads.some(read => read.whole) ||
				(run.accounting.wholeSessionRead && !run.accounting.reads.some(read => read.whole)) ||
				run.events.some(
					event =>
						event.order <= idleOrder &&
						event.phase !== "compaction" &&
						((event.kind === "open" && event.path === "full") ||
							(event.kind === "load" && (event.point === "begin" || event.point === "join"))),
				))
		)
			wholeSessionRead = true;
	}
	const proof = compactions.filter(item => item.stop === input.stop);
	let compactionVerified = false;
	if (compared && stop && partial.length === 1 && full.length === 1) {
		failures.push(...(await compareReplayRuns({ manifest, stop, partial: partial[0]!, full: full[0]! })));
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
				if (
					sha256(await confinedSnapshot(item.entryFile!, manifest.runDir)) !== item.entryDigest ||
					sha256(await confinedSnapshot(item.recordFile!, manifest.runDir)) !== item.recordDigest
				)
					failures.push({ code: "compaction-proof-digest-mismatch", stop: input.stop });
				else compactionVerified = item.failures.length === 0;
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
		partialEventDigest: partial.length === 1 ? sha256(JSON.stringify(partial[0]!.events)) : null,
		fullEventDigest: full.length === 1 ? sha256(JSON.stringify(full[0]!.events)) : null,
		partialProcess: partial.length === 1 ? partial[0]!.result.process : null,
		fullProcess: full.length === 1 ? full[0]!.result.process : null,
		wholeSessionRead,
		compared: compared && partial.length === 1 && full.length === 1,
		compactionVerified,
		failures,
		report: reportForReplay({ manifest, runs, compactions }, localVerdict).filter(
			row => Reflect.get(row, "kind") !== "verdict" && Reflect.get(row, "kind") !== "record",
		),
	};
	return { ...receipt, receiptDigest: receiptDigest(receipt) };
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
		if (stop.recordBytes <= 0 || stop.recordBytes >= 256 * 1024 || stop.idSetBytes <= 0)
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
	for (const stop of eligible) if (!seen.has(stop.k)) failures.push({ code: "stop-receipt-missing", stop: stop.k });
	if (wholeStops.size * 20 > eligible.length) failures.push({ code: "whole-read-rate", stop: -1 });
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
	return {
		status: failures.length ? "fail" : decisionRequired ? "decision-required" : "pass",
		failures,
		eligibleCompactions: eligible.length,
		wholeReadCompactions: wholeStops.size,
		comparisonStops: comparisons,
	};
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
			}),
		);
	return verdictForReceipts({ manifest: input.manifest, receipts });
}

export function reportForReplay(input: ReplayVerdictInput, verdict: ReplayVerdict): object[] {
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
			signalDigest: run.result.signal === null ? null : sha256(run.result.signal),
			databaseDropped: run.result.databaseDropped,
			yieldedBytes: run.accounting.yieldedBytes,
			databasePayloadBytes: run.accounting.databasePayloadBytes,
			databasePartFetches: run.accounting.databasePartFetches,
			databaseSessionFetches: run.accounting.databaseSessionFetches,
			databaseMetadataRows: run.accounting.databaseMetadataRows,
			boundaryBytes: run.accounting.boundaryBytes,
		});
		let appendReads: StorageEvent[] | null = null;
		try {
			appendReads = appendStorage(run.events, operationParents(run.events)).reads;
		} catch {
			// Conflicting operation parents fail the run in its verdict; the row then names no reads.
		}
		const causes = appendReads === null ? null : appendReadCauses(appendReads, run.accounting);
		rows.push({
			kind: "append-reads",
			process: run.result.process,
			stop: run.result.stop,
			way: run.result.way,
			streamed: causes === null ? null : Object.hasOwn(causes, "position-stream"),
			reads: appendReads === null ? null : appendReads.filter(event => event.point === "begin").length,
			bytes: appendReads === null ? null : appendReads.reduce((sum, event) => sum + (event.returned?.bytes ?? 0), 0),
			causes,
		});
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
			partialEventDigest: receipt.partialEventDigest,
			fullEventDigest: receipt.fullEventDigest,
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
