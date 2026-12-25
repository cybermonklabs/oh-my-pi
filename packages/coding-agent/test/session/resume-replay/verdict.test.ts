import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../../../src/config/settings";
import { encodeReducerState } from "../../../src/session/session-reducers";
import {
	compareReplayRuns,
	diffJsonPointers,
	missedMessagesOf,
	normalizeMintedBytes,
	sha256,
	withoutRecordsAtEntries,
} from "./compare";
import type {
	DatabaseEvent,
	ReaderEvent,
	ReplayAccounting,
	ReplayCallEvidence,
	ReplayCompactionPlan,
	ReplayCompactionProof,
	ReplayEvent,
	ReplayFailure,
	ReplayGeneratedSizeReceipt,
	ReplayServiceEvidence,
	ReplayManifest,
	ReplayProcessResult,
	ReplayRunIdentity,
	ReplayStop,
	ReplayTreeIdentity,
	RequestEvent,
	StorageEvent,
	WriteEvent,
} from "./contracts";
import { REPLAY_CONTROLS } from "./controls";
import { attributeThrows } from "./fences";
import { replayDiscoveryOverlay } from "./discovery-overlay";
import { replayModelKey } from "./network-guard";
import { proveReplayCompaction } from "./process-runner";
import { selectReplayStops } from "./stop-selection";
import {
	evaluateReplayStop,
	reportForReceipts,
	reportForReplay,
	type ReplayStopReceipt,
	type ReplayVerdictInput,
	verdictForReceipts,
	verdictForReplay,
} from "./verdict";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
const codes = (text: string) => Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("fixture-model-missing");
function stop(k: number): ReplayStop {
	return {
		k,
		compactionId: `record-${k}`,
		entryIndex: 3,
		end: 1000,
		cut: { id: "cut", index: 2, start: 500, bytes: 100, digest: "0".repeat(64) },
		compaction: { id: `record-${k}`, index: 3, start: 600, bytes: 400, digest: "0".repeat(64) },
		at: 100,
		resumeAt: 60100,
		cooldownMovedFrom: null,
		eligible: true,
		exclusion: null,
		walk: [{ start: 500, bytes: 500 }],
		position: {
			position: { kind: "start" },
			rawPosition: { kind: "start" },
			markerId: null,
			pendingId: null,
			unfinishedId: null,
		},
		cards: 0,
		comparison: true,
		selectionReasons: [],
		model,
		modelSource: {
			entryId: "assistant",
			index: 1,
			selector: `${model.provider}/${model.id}`,
			descriptorSha256: sha256(JSON.stringify(model)),
		},
		role: { role: "implementer", issue: null, tree: null, project: "legion", controller: false },
		recordBytes: 500,
		idSetBytes: 10,
		cardTimesBytes: 0,
	};
}
function tree(root: string, change: Partial<ReplayTreeIdentity> = {}): ReplayTreeIdentity {
	return { root, commit: "0".repeat(40), clean: true, control: null, ...change };
}
/** A run with no control on clean trees, as a final run records itself. */
function finalRun(): ReplayRunIdentity {
	return {
		control: "",
		developmentSubset: null,
		diagnose: false,
		trees: { fork: tree("/fork"), legion: tree("/legion") },
	};
}
/**
 * The sealed receipt of a run of the generated five-day session on `run`'s trees and control under `manifest`'s plugin
 * entries and carry rules, 30 compactions every record held, the head's plugin reducers less `removed`.
 */
function generatedReceipt(
	manifest: ReplayManifest,
	run: ReplayRunIdentity,
	removed: string[],
	change: Partial<Omit<ReplayGeneratedSizeReceipt, "receiptDigest">> = {},
): ReplayGeneratedSizeReceipt {
	const body: Omit<ReplayGeneratedSizeReceipt, "receiptDigest"> = {
		version: 1,
		control: run.control,
		trees: run.trees,
		pluginEntries: manifest.pluginEntries,
		failure: null,
		declarations: { ids: [], removed, plugins: "4".repeat(64), rules: manifest.carryRulesDigest },
		hours: 120,
		compactions: 30,
		held: 30,
		recordBytes: Array.from({ length: 30 }, () => 200_000),
		maxCardStateBytes: 1000,
		...change,
	};
	return { ...body, receiptDigest: sha256(JSON.stringify(body)) };
}
async function fixture(): Promise<ReplayVerdictInput> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-verdict-"));
	scratch.push(dir);
	const scope = JSON.stringify(["hindsight", "http://recorded.invalid", "bank", ["project:legion"], "all"]);
	const manifest: ReplayManifest = {
		version: 1,
		purpose: "smoke",
		smokeStage: "compaction",
		runDir: dir,
		source: { path: path.join(dir, "source"), bytes: 100000, entries: 100, sha256: "0".repeat(64) },
		work: { path: path.join(dir, "work"), bytes: 100000, sha256: "0".repeat(64) },
		linesFile: path.join(dir, "lines"),
		sessionId: "recorded-session",
		scope,
		reducersDigest: "0".repeat(64),
		carryRulesDigest: "0".repeat(64),
		settingsFile: path.join(dir, "settings"),
		roleSettingsFile: path.join(dir, "role"),
		pluginEntries: [],
		recallAnswerFile: path.join(dir, "recall-answer"),
		recallAnswerDigest: sha256("unrecorded recall"),
		modelsConfigFile: path.join(dir, "models.yml"),
		modelsConfigDigest: sha256("routed models"),
		stops: [stop(1)],
		comparisonStops: [1],
		userEntryIndexes: [],
		exactRefusals: {},
		markerBytes: 100,
		largestMarkerBytes: 100,
		markerDecision: "not-needed",
	};
	let order = 0;
	const base = () => ({
		process: 1,
		stop: 1,
		way: "partial" as const,
		phase: "turn" as const,
		operation: 1,
		order: ++order,
		elapsedMs: order,
		rssBytes: 100,
	});
	const events: ReplayEvent[] = [];
	const status = (
		name:
			| "startup-complete"
			| "get-state"
			| "hindsight-ready"
			| "retain-idle"
			| "scope"
			| "project-label"
			| "capability-probe"
			| "turn-complete",
		extra: object = {},
	) => events.push({ ...base(), kind: "status", name, ok: true, ...extra });
	events.push({
		...base(),
		kind: "open",
		phase: "open",
		path: "partial",
		recordId: "record-1",
		cutId: "cut",
		cause: "record",
	});
	// The phase-stall reader runs at the open, before the RPC startup settles; the trial-journal reader at the turn.
	for (const point of ["begin", "end"] as const)
		events.push({ ...base(), phase: "open", kind: "reader", reader: "pi-legion.phase-stall", point });
	status("startup-complete");
	status("get-state");
	status("hindsight-ready");
	status("scope", { count: 1, digest: sha256(scope) });
	status("project-label", { digest: sha256("legion") });
	status("capability-probe", { count: 0 });
	events.push({
		...base(),
		kind: "status",
		name: "hindsight-settings",
		ok: true,
		settings: { mode: "append", retainEveryTurns: 1, overlapTurns: 0, scopeDigest: sha256(scope) },
	});
	events.push({ ...base(), kind: "status", name: "recall-reuse", ok: true, reused: true });
	for (const point of ["begin", "end"] as const)
		events.push({ ...base(), kind: "reader", reader: "pi-legion.trial-journal", point });
	for (const point of ["sent", "received", "answered"] as const)
		events.push({
			...base(),
			phase: "state",
			kind: "request",
			service: "hindsight",
			requestKind: "bank-config",
			requestId: 1,
			bodyFile: null,
			bodyDigest: sha256(""),
			probe: true,
			turnOwned: false,
			point,
			client: "real-hindsight",
			answeredInProcess: point === "answered",
			connectionOpened: false,
		});
	const requestFile = path.join(dir, "request.json");
	await Bun.write(requestFile, '{"messages":[]}');
	const userFile = path.join(dir, "new-user.json");
	await Bun.write(
		userFile,
		'{"type":"message","id":"new-user","message":{"role":"user","content":[{"type":"text","text":"continue"}]}}',
	);
	events.push({
		...base(),
		kind: "write",
		point: "entry",
		entryFile: userFile,
		entryId: "new-user",
		entryType: "message",
		turnOwned: true,
	});
	events.push({
		...base(),
		kind: "request",
		service: "model",
		requestKind: "completion",
		requestId: 2,
		bodyFile: requestFile,
		bodyDigest: sha256('{"messages":[]}'),
		probe: false,
		turnOwned: true,
		point: "sent",
	});
	events.push({
		...base(),
		kind: "request",
		service: "model",
		requestKind: "completion",
		requestId: 2,
		bodyFile: requestFile,
		bodyDigest: sha256('{"messages":[]}'),
		probe: false,
		turnOwned: true,
		point: "received",
	});
	events.push({
		...base(),
		kind: "request",
		service: "model",
		requestKind: "completion",
		requestId: 2,
		bodyFile: requestFile,
		bodyDigest: sha256('{"messages":[]}'),
		probe: false,
		turnOwned: true,
		point: "answered",
	});
	const retainBody = '{"text":"turn","operation_id":"operation"}';
	const retainFile = path.join(dir, "retain.json");
	await Bun.write(retainFile, retainBody);
	events.push({ ...base(), kind: "claim", point: "acquire", claimId: 7, confirmed: true, lost: false });
	events.push({ ...base(), kind: "claim", point: "before-read", claimId: 7, confirmed: true, lost: false });
	events.push({ ...base(), kind: "operation", point: "begin", name: "hindsight.append", operation: 50 });
	events.push({
		...base(),
		kind: "storage",
		point: "begin",
		operation: 51,
		parentOperation: 50,
		readId: 9,
		method: "readRange",
		path: manifest.work.path,
		requested: { start: 500, bytes: 100 },
		claimId: 7,
	});
	events.push({
		...base(),
		kind: "storage",
		point: "yield",
		operation: 51,
		parentOperation: 50,
		readId: 9,
		method: "readRange",
		path: manifest.work.path,
		requested: { start: 500, bytes: 100 },
		returned: { start: 500, bytes: 100 },
		claimId: 7,
	});
	events.push({
		...base(),
		kind: "storage",
		point: "end",
		operation: 51,
		parentOperation: 50,
		readId: 9,
		method: "readRange",
		path: manifest.work.path,
		requested: { start: 500, bytes: 100 },
		claimId: 7,
	});
	events.push({ ...base(), kind: "claim", point: "after-read", claimId: 7, confirmed: true, lost: false });
	const pendingFile = path.join(dir, "pending.json");
	await Bun.write(
		pendingFile,
		JSON.stringify({
			type: "custom",
			id: "pending",
			customType: "hindsight_append_pending",
			data: {
				version: 1,
				scopeCodes: codes(scope),
				lastEntryCodes: codes("new-user"),
				documentCodes: codes("document"),
				operationCodes: codes("operation"),
				replace: false,
				parts: ["turn"],
				sourceTime: 1,
				sessionIdCodes: codes("recorded-session"),
				metadata: {},
				entities: [{ text: "entity", type: "fact" }],
			},
		}),
	);
	events.push({
		...base(),
		kind: "write",
		point: "entry",
		entryFile: pendingFile,
		entryId: "pending",
		entryType: "hindsight_append_pending",
		turnOwned: true,
		scopeDigest: sha256(scope),
	});
	for (const point of ["sent", "received", "answered"] as const)
		events.push({
			...base(),
			kind: "request",
			service: "hindsight",
			requestKind: "retain",
			requestId: 3,
			bodyFile: retainFile,
			bodyDigest: sha256(retainBody),
			probe: false,
			turnOwned: true,
			point,
		});
	const markerFile = path.join(dir, "marker.json");
	await Bun.write(
		markerFile,
		JSON.stringify({
			type: "custom",
			id: "marker",
			customType: "hindsight_append",
			data: {
				version: 1,
				scopeCodes: codes(scope),
				lastEntryCodes: codes("new-user"),
				documentCodes: codes("document"),
				lastOperationCodes: codes("operation"),
				openOperationCodes: [],
				replaceNext: false,
				refused: false,
				entities: [{ text: "entity", type: "fact" }],
				entityClaims: 1,
			},
		}),
	);
	events.push({
		...base(),
		kind: "write",
		point: "entry",
		entryFile: markerFile,
		entryId: "marker",
		entryType: "hindsight_append",
		turnOwned: true,
		scopeDigest: sha256(scope),
	});
	events.push({ ...base(), kind: "operation", point: "end", name: "hindsight.append", operation: 50 });
	status("turn-complete");
	status("retain-idle", { count: 0 });
	events.push({
		...base(),
		kind: "claim",
		phase: "shutdown",
		point: "release",
		claimId: 7,
		confirmed: true,
		lost: false,
	});
	const result: ReplayProcessResult = {
		process: 1,
		stop: 1,
		way: "partial",
		completed: true,
		exitCode: 0,
		signal: null,
		timedOut: false,
		eventsFile: path.join(dir, "events"),
		writesFile: path.join(dir, "writes"),
		compactionEntryFile: null,
		compactionRecordFile: null,
		fullFoldRecordFile: null,
		databaseDropped: true,
		storedBytes: "matched",
		services: { proxyRefusals: [] },
		compactionRecordSizes: null,
		diagnose: false,
	};
	const accounting: ReplayAccounting = {
		stop: 1,
		failures: [],
		reads: [
			{
				operation: 51,
				readId: 9,
				cause: "stretch",
				whole: false,
				allowed: true,
				bytes: 100,
				fetches: 0,
				ranges: [{ start: 500, bytes: 100 }],
			},
		],
		wholeSessionRead: false,
		yieldedBytes: 100,
		databasePayloadBytes: 0,
		databasePartFetches: 0,
		databaseSessionFetches: 0,
		databaseMetadataRows: 0,
		boundaryBytes: 0,
		blobFetches: [],
	};
	const proofFile = path.join(dir, "compaction-proof");
	await Bun.write(proofFile, "{}");
	const modelTarget = path.join(dir, "model-target");
	const retainTarget = path.join(dir, "retain-target");
	await Bun.write(modelTarget, "/v1/completions");
	await Bun.write(retainTarget, "/v1/retain");
	for (let index = 0; index < events.length; index++) {
		const event = events[index]!;
		if (event.kind === "request" && !event.probe)
			events[index] = {
				...event,
				method: "POST",
				targetFile: event.service === "model" ? modelTarget : retainTarget,
				pathDigest: sha256(event.service === "model" ? "/v1/completions" : "/v1/retain"),
			};
	}
	for (let index = 0; index < events.length; index++) {
		const event = events[index]!;
		if (event.kind !== "reader" || event.point !== "end") continue;
		const answerFile = path.join(dir, `reader-${index}`);
		await Bun.write(answerFile, event.reader === "pi-legion.phase-stall" ? '{"phase":"ready"}' : "false");
		events[index] = { ...event, answerFile };
	}
	const fullEvents = events.map(event =>
		event.kind === "open"
			? {
					...event,
					process: 2,
					way: "full" as const,
					path: "full" as const,
					cause: "other" as const,
					recordId: null,
					cutId: null,
				}
			: { ...event, process: 2, way: "full" as const },
	);
	return {
		manifest,
		runs: [
			{ result, events, accounting },
			{
				result: { ...result, process: 2, way: "full" },
				events: fullEvents,
				accounting: { ...accounting, reads: [] },
			},
		],
		compactions: [
			{
				stop: 1,
				failures: [],
				entryFile: proofFile,
				recordFile: proofFile,
				entryDigest: sha256("{}"),
				recordDigest: sha256("{}"),
			},
		],
		run: finalRun(),
	};
}
function replaceEvent(
	input: ReplayVerdictInput,
	predicate: (event: ReplayEvent) => boolean,
	change: (event: ReplayEvent) => ReplayEvent,
): void {
	input.runs[0]!.events = input.runs[0]!.events.map(event => (predicate(event) ? change(event) : event));
}
async function failureCodes(input: ReplayVerdictInput): Promise<string[]> {
	return (await verdictForReplay(input)).failures.map(failure => failure.code);
}
/**
 * Has the partial way's trial-journal read end in that reducer's typed error, as pi-legion's bare call does where the
 * reducer was left out: the call is not made again, so no answer follows it.
 */
function throwTrialJournal(input: ReplayVerdictInput): void {
	const partial = input.runs[0]!;
	const at = partial.events.findIndex(
		event => event.kind === "reader" && event.reader === "pi-legion.trial-journal" && event.point === "end",
	);
	const read = partial.events[at]!;
	const call = {
		process: read.process,
		stop: read.stop,
		way: read.way,
		phase: read.phase,
		operation: read.operation,
		elapsedMs: read.elapsedMs,
		rssBytes: read.rssBytes,
		order: read.order,
	};
	partial.events = partial.events
		.toSpliced(
			at,
			1,
			{
				...call,
				kind: "throw",
				errorId: 1,
				reducer: "pi-legion.trial-journal",
				caller: "session/session-reducers.ts",
				reason: "0",
			},
			{ ...call, kind: "reader", reader: "pi-legion.trial-journal", point: "error", errorId: 1 },
		)
		.map((event, position) => ({ ...event, order: position + 1 }));
}
/**
 * Gives the stop a record recorded before the stop and left unfinished through `recorded-last`, and has both ways finish
 * it before the event `at` picks (by default the turn's own claim's write): the record's resend, then the turn-owned
 * marker that completes it, naming `named`. The record is a retain record of the earlier mode, whose resend carries no
 * operation, or with `append` an append claim of operation `recorded-operation`, whose resend carries `append.sent`.
 */
async function recordedFinish(
	input: ReplayVerdictInput,
	{
		named = "recorded-last",
		at = event => event.kind === "write" && event.entryType === "hindsight_append_pending",
		append,
	}: { named?: string; at?: (event: ReplayEvent) => boolean; append?: { sent: string } } = {},
): Promise<void> {
	const { manifest } = input;
	const stop = manifest.stops[0]!;
	stop.position.unfinishedId = "recorded";
	stop.position.latestRecord = { id: "recorded", namedId: "recorded-last", held: true, role: "pending" };
	const header = `${JSON.stringify({ type: "session", id: "recorded-session" })}\n`;
	const record = `${JSON.stringify({
		type: "custom",
		id: "recorded",
		...(append
			? {
					customType: "hindsight_append_pending",
					data: {
						version: 1,
						scopeCodes: codes(manifest.scope),
						lastEntryCodes: codes("recorded-last"),
						documentCodes: codes("document"),
						operationCodes: codes("recorded-operation"),
						replace: false,
						parts: ["old"],
						sourceTime: 0,
						sessionIdCodes: codes("recorded-session"),
						metadata: {},
						entities: [{ text: "entity", type: "fact" }],
					},
				}
			: {
					customType: "hindsight_retain_pending",
					data: {
						version: 1,
						scopeCodes: codes(manifest.scope),
						lastEntryCodes: codes("recorded-last"),
						firstEntryCodes: codes("recorded-first"),
						transcriptParts: ["old"],
						sourceTime: 0,
						documentTime: 0,
						sessionIdCodes: codes("recorded-session"),
					},
				}),
	})}\n`;
	await Bun.write(manifest.work.path, header + record);
	await Bun.write(
		manifest.linesFile,
		`${JSON.stringify({ id: "recorded", index: 0, start: header.length, bytes: record.length, digest: sha256(record) })}\n`,
	);
	const body = JSON.stringify(append ? { text: "old", operation_id: append.sent } : { text: "old" });
	const bodyFile = path.join(manifest.runDir, "finish.json");
	await Bun.write(bodyFile, body);
	const markerFile = path.join(manifest.runDir, "finish-marker.json");
	const markerType = append ? "hindsight_append" : "hindsight_retain";
	await Bun.write(
		markerFile,
		JSON.stringify({
			type: "custom",
			id: "finished",
			customType: markerType,
			// The product's marker after a sent append claim carries the document's entity union and claim count.
			data: append
				? {
						version: 1,
						scopeCodes: codes(manifest.scope),
						lastEntryCodes: codes(named),
						documentCodes: codes("document"),
						lastOperationCodes: codes("recorded-operation"),
						openOperationCodes: [codes("recorded-operation")],
						replaceNext: false,
						refused: false,
						entities: [{ text: "entity", type: "fact" }],
						entityClaims: 1,
					}
				: {
						version: 1,
						scope: manifest.scope,
						lastEntryId: named,
						scopeCodes: codes(manifest.scope),
						lastEntryCodes: codes(named),
						documentTime: 0,
					},
		}),
	);
	for (const run of input.runs) {
		const index = run.events.findIndex(at);
		const before = run.events[index]!;
		const retain = run.events.find(
			(event): event is RequestEvent => event.kind === "request" && event.requestKind === "retain",
		)!;
		const resend = (["sent", "received", "answered"] as const).map((point): RequestEvent => ({
			...retain,
			requestId: 4,
			bodyFile,
			bodyDigest: sha256(body),
			point,
		}));
		const marker: WriteEvent = {
			process: before.process,
			stop: before.stop,
			way: before.way,
			phase: before.phase,
			operation: before.operation,
			elapsedMs: before.elapsedMs,
			rssBytes: before.rssBytes,
			order: before.order,
			kind: "write",
			point: "entry",
			entryFile: markerFile,
			entryId: "finished",
			entryType: markerType,
			turnOwned: true,
			scopeDigest: sha256(manifest.scope),
		};
		run.events = [...run.events.slice(0, index), ...resend, marker, ...run.events.slice(index)].map(
			(event, position) => ({ ...event, order: position + 1 }),
		);
	}
}
/**
 * The failure codes of comparing `input`'s two ways once each way's first reader read is a `reader` read answering its
 * entry of `answers` (partial, full), asked `query` when one is given.
 */
async function readerComparison(
	input: ReplayVerdictInput,
	reader: string,
	answers: readonly [unknown, unknown],
	query?: string,
): Promise<string[]> {
	for (const [index, answer] of answers.entries()) {
		const run = input.runs[index]!;
		const answerFile = path.join(input.manifest.runDir, `${run.result.way}-${reader}-answer`);
		await Bun.write(answerFile, JSON.stringify(answer));
		const queryFile =
			query === undefined ? undefined : path.join(input.manifest.runDir, `${run.result.way}-${reader}-query`);
		if (queryFile) await Bun.write(queryFile, JSON.stringify(query));
		const read: ReaderEvent = {
			process: run.result.process,
			stop: run.result.stop,
			way: run.result.way,
			order: 0,
			phase: "open",
			operation: 1,
			elapsedMs: 0,
			rssBytes: 0,
			kind: "reader",
			reader,
			point: "end",
			answerFile,
			queryFile,
		};
		run.events = [read, ...run.events];
	}
	return (
		await compareReplayRuns({
			manifest: input.manifest,
			stop: input.manifest.stops[0]!,
			partial: input.runs[0]!,
			full: input.runs[1]!,
		})
	).map(failure => failure.code);
}

describe("replay verdict admission", () => {
	it("accepts a completed partial RPC turn with a received retain and passive idle", async () => {
		const verdict = await verdictForReplay(await fixture());
		expect(verdict.failures.map(failure => failure.code)).toEqual([]);
		expect(verdict.status).toBe("pass");
	});
	it.each(["completed", "exitCode", "signal", "timedOut"] as const)(
		"rejects unsuccessful child field %s",
		async field => {
			const input = await fixture();
			const result = input.runs[0]!.result;
			if (field === "completed") result.completed = false;
			else if (field === "exitCode") result.exitCode = 2;
			else if (field === "signal") result.signal = "SIGTERM";
			else result.timedOut = true;
			expect(await failureCodes(input)).toContain("process-incomplete");
		},
	);
	it.each(["child", "parent"] as const)("names a way stopped past the RSS limit by its %s", async stopped => {
		const input = await fixture();
		const result = input.runs[0]!.result;
		result.completed = false;
		result.rssLimit = { process: stopped, rssBytes: 7001 * 1048576, limitBytes: 7000 * 1048576 };
		const codes = await failureCodes(input);
		expect(codes).toContain(`process-rss-limit-${stopped}`);
		expect(codes).toContain("process-incomplete");
	});
	// A statement that failed in the client before it reached the server means PostgreSQL ended the connection under an
	// open transaction. The replay's server is local with no pooler, so only a transaction idled past the store's own cap
	// (25P03) or a terminated backend (57P01) ends that way, and the way fails under the status's name.
	it("fails a way whose events record a statement that never reached the server", async () => {
		const input = await fixture();
		const run = input.runs[0]!;
		const last = run.events.at(-1)!;
		run.events = [
			...run.events,
			{
				process: last.process,
				stop: last.stop,
				way: last.way,
				order: last.order + 1,
				phase: last.phase,
				operation: last.operation,
				elapsedMs: last.elapsedMs,
				rssBytes: last.rssBytes,
				kind: "status",
				name: "sql-unsent",
				ok: false,
				digest: sha256("COMMIT"),
				detail: "1-3",
			},
		];
		expect(await failureCodes(input)).toEqual(["sql-unsent"]);
	});

	it("fails a way by name when a cancelled compaction consumed a fixed id ordinal", async () => {
		const input = await fixture();
		const run = input.runs.find(run => run.result.way === "full")!;
		const last = run.events.at(-1)!;
		run.events = [
			...run.events,
			{
				...last,
				order: last.order + 1,
				kind: "status",
				name: "compaction-attempt-unrecorded",
				ok: false,
				detail: "cancel01",
			},
		];
		expect(await failureCodes(input)).toEqual(["compaction-attempt-unrecorded"]);
	});
	// A way whose child was stopped in its full fold leaves the fold's record unwritten while its snapshot names it; that
	// way's failure must fail its stop's proof and let the run go on to its verdict. For a way that completed, the same
	// missing record is a harness fault the proof must not hide.
	it("fails the proof of a stop whose way did not complete instead of reading the snapshots it left unwritten", async () => {
		const input = await fixture();
		const dir = input.manifest.runDir;
		const manifestFile = path.join(dir, "manifest.json");
		await Bun.write(manifestFile, JSON.stringify(input.manifest));
		await Bun.write(path.join(dir, "input.json"), JSON.stringify({ manifestFile }));
		const unwritten = path.join(dir, "full-fold-record.json");
		const provenance = path.join(dir, "full-fold-proof.json");
		await Bun.write(provenance, JSON.stringify({ recordFile: unwritten }));
		const full = input.runs[1]!;
		const last = full.events.at(-1)!;
		full.events = [
			...full.events,
			{
				process: last.process,
				stop: last.stop,
				way: last.way,
				order: last.order + 1,
				phase: "compaction",
				operation: last.operation + 1,
				elapsedMs: last.elapsedMs,
				rssBytes: last.rssBytes,
				kind: "operation",
				point: "begin",
				name: "buildResumeRecordCandidate",
				reason: "full-fold",
				snapshotFile: provenance,
			},
		];
		full.result = { ...full.result, completed: false, exitCode: 137 };
		const plan: ReplayCompactionPlan = {
			model,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			thresholdTokens: 1,
			graceTokens: 0,
			settingsFile: input.manifest.roleSettingsFile,
			method: "snapcompact",
			contextWindow: 200_000,
		};
		const prove = () =>
			proveReplayCompaction({
				stop: input.manifest.stops[0]!,
				plan,
				settings: Settings.isolated({}),
				runDir: dir,
				runs: input.runs,
			});
		const failed: ReplayCompactionProof = {
			stop: 1,
			failures: [{ code: "compaction-way-incomplete", stop: 1, way: "full" }],
			entryFile: null,
			recordFile: null,
			entryDigest: null,
			recordDigest: null,
		};
		await expect(prove()).resolves.toEqual(failed);
		input.compactions = [failed];
		const verdict = await verdictForReplay(input);
		expect(verdict.status).toBe("fail");
		expect(verdict.failures).toContainEqual(
			expect.objectContaining({ code: "compaction-way-incomplete", stop: 1, way: "full" }),
		);
		full.result = { ...full.result, completed: true, exitCode: 0 };
		await expect(prove()).rejects.toMatchObject({ code: "ENOENT", path: unwritten });
	});
	it("fails the stop on compaction-build-interleaved and preserves its recorded-entry evidence", async () => {
		const code = "compaction-build-interleaved";
		const input = await fixture();
		const entries = [
			{
				id: "late0001",
				kind: "extension-note",
				operation: 20,
				operationName: "SessionManager.appendCustomEntry",
			},
		];
		input.compactions[0]!.failures = [{ code, stop: 1, way: "full", entries }];
		const verdict = await verdictForReplay(input);
		expect(verdict.status).toBe("fail");
		expect(verdict.failures).toContainEqual(expect.objectContaining({ code, stop: 1, way: "full", entries }));
	});
	it.each(["wrong-record", "wrong-cut", "tail-rule", "clock", "digest"])("rejects %s admission", async control => {
		const input = await fixture();
		replaceEvent(
			input,
			event => event.kind === "open",
			event =>
				event.kind !== "open"
					? event
					: {
							...event,
							recordId: control === "wrong-record" ? "wrong" : event.recordId,
							cutId: control === "wrong-cut" ? "wrong" : event.cutId,
							path: control === "tail-rule" ? "full" : event.path,
							cause:
								control === "clock"
									? "clock"
									: control === "digest"
										? "digest"
										: control === "tail-rule"
											? "tail-rule"
											: event.cause,
						},
		);
		expect((await verdictForReplay(input)).status).toBe("fail");
	});
	it.each(["pi-legion.phase-stall", "pi-legion.trial-journal", "pi-envoy.card-times"])(
		"rejects missing actual %s reader",
		async reader => {
			const input = await fixture();
			if (reader === "pi-envoy.card-times") input.manifest.stops[0]!.cards = 1;
			input.runs[0]!.events = input.runs[0]!.events.filter(
				event => event.kind !== "reader" || event.reader !== reader,
			);
			expect(await failureCodes(input)).toContain("reader-missing");
		},
	);
	// A reader whose reducer was left out hits the fence: its first call ends in the typed error, and the call made
	// once the load has read the session answers it, which counts only by the reader's point, the end of the open.
	it.each([
		["finds the phase-stall reader that answers after its fenced call, by the end of the open", "open", false],
		["fails the phase-stall reader whose fenced call no call answers after", "none", true],
		["fails the phase-stall reader that answers after its fenced call only once the open has ended", "late", true],
	] as const)("%s", async (_name, retry, missing) => {
		const input = await fixture();
		const partial = input.runs[0]!;
		const at = partial.events.findIndex(
			event => event.kind === "reader" && event.reader === "pi-legion.phase-stall" && event.point === "begin",
		);
		const answered = partial.events[at]!;
		const { process: owner, stop: k, way, elapsedMs, rssBytes } = answered;
		const call = (order: number) => ({
			process: owner,
			stop: k,
			way,
			elapsedMs,
			rssBytes,
			order,
			phase: "open" as const,
		});
		const fenced: ReplayEvent[] = [
			{
				...call(answered.order - 0.75),
				operation: 2,
				kind: "reader",
				reader: "pi-legion.phase-stall",
				point: "begin",
			},
			{
				...call(answered.order - 0.5),
				operation: 2,
				kind: "throw",
				errorId: 1,
				caller: "session/session-reducers.ts",
				reason: "0",
			},
			{
				...call(answered.order - 0.25),
				operation: 2,
				kind: "reader",
				reader: "pi-legion.phase-stall",
				point: "error",
				errorId: 1,
			},
		];
		const startup = partial.events.find(event => event.kind === "status" && event.name === "startup-complete")!;
		const retried =
			retry === "none"
				? []
				: partial.events
						.slice(at, at + 2)
						.map((event, index) =>
							retry === "late" ? { ...event, order: startup.order + 0.25 * (index + 1) } : event,
						);
		partial.events = [...partial.events.slice(0, at), ...fenced, ...retried, ...partial.events.slice(at + 2)].sort(
			(left, right) => left.order - right.order,
		);
		expect((await failureCodes(input)).includes("reader-missing")).toBe(missing);
	});
	// pi-legion reads its trial journal at the turn with no history read around the call: where its reducer was left
	// out, the call ends in the typed error and is not made again, so the reader never answers and the throw stays
	// unanswered.
	it("fails the trial-journal reader whose call throws the typed error and is not made again", async () => {
		const input = await fixture();
		throwTrialJournal(input);
		const trialJournal = sha256("pi-legion.trial-journal");
		const { failures } = await verdictForReplay(input);
		expect(failures.filter(failure => failure.way === "partial")).toEqual([
			expect.objectContaining({ code: "reader-missing", digest: trialJournal }),
			expect.objectContaining({ code: "throw-unanswered", digest: trialJournal }),
		]);
	});
	it.each([
		"scope",
		"project-label",
		"overlap",
		"probe",
		"retain-arrival",
		"retain-settlement",
		"idle",
		"failed-retain",
		"reuse",
		"claim",
	])("rejects %s evidence control", async control => {
		const input = await fixture();
		if (control === "scope" || control === "project-label")
			replaceEvent(
				input,
				event => event.kind === "status" && event.name === control,
				event => (event.kind !== "status" ? event : { ...event, digest: sha256("wrong") }),
			);
		if (control === "overlap")
			replaceEvent(
				input,
				event => event.kind === "status" && event.name === "hindsight-settings",
				event =>
					event.kind !== "status"
						? event
						: {
								...event,
								settings: {
									mode: "append",
									retainEveryTurns: 1,
									overlapTurns: 1,
									scopeDigest: sha256(input.manifest.scope),
								},
							},
			);
		if (control === "probe")
			replaceEvent(
				input,
				event => event.kind === "request" && event.probe,
				event => (event.kind !== "request" ? event : { ...event, connectionOpened: true }),
			);
		if (control === "retain-arrival" || control === "retain-settlement")
			input.runs[0]!.events = input.runs[0]!.events.filter(
				event =>
					event.kind !== "request" ||
					event.requestKind !== "retain" ||
					event.point !== (control === "retain-arrival" ? "received" : "answered"),
			);
		if (control === "idle")
			input.runs[0]!.events = input.runs[0]!.events.filter(
				event => event.kind !== "status" || event.name !== "retain-idle",
			);
		if (control === "failed-retain")
			replaceEvent(
				input,
				event => event.kind === "status" && event.name === "retain-idle",
				event => (event.kind !== "status" ? event : { ...event, name: "retain-failed", ok: false }),
			);
		if (control === "reuse") {
			const sent = input.runs[0]!.events.find(
				event => event.kind === "request" && event.requestKind === "retain" && event.point === "sent",
			)!;
			input.runs[0]!.events = [
				...input.runs[0]!.events,
				{
					...sent,
					order: 1000,
					kind: "request",
					service: "hindsight",
					requestKind: "recall",
					requestId: 10,
					bodyFile: null,
					bodyDigest: sha256(""),
					turnOwned: true,
					probe: false,
					point: "sent",
				},
			];
		}
		if (control === "claim")
			replaceEvent(
				input,
				event => event.kind === "claim" && event.point === "after-read",
				event => (event.kind !== "claim" ? event : { ...event, claimId: 8 }),
			);
		expect((await verdictForReplay(input)).status).toBe("fail");
	});
	it("propagates database accounting failures without exposing their data", async () => {
		const input = await fixture();
		input.runs[0]!.accounting.failures.push({
			code: "database-part-outside-permission",
			stop: 1,
			digest: sha256("private"),
		});
		expect(await failureCodes(input)).toContain("database-part-outside-permission");
	});
	it("requires an architect decision above one percent marker bytes", async () => {
		const input = await fixture();
		input.manifest.markerBytes = 1001;
		expect((await verdictForReplay(input)).status).toBe("decision-required");
		input.manifest.markerDecision = "approved";
		expect((await verdictForReplay(input)).status).toBe("decision-required");
		const receipt = await evaluateReplayStop({ ...input, stop: 1 });
		const markerDecisionAttestation = {
			sourceSha256: input.manifest.source.sha256,
			workSha256: input.manifest.work.sha256,
			markerBytes: 1001,
			totalBytes: input.manifest.source.bytes,
			decisionRef: "dispatch://INFRA-7923/comment/00000000-0000-4000-8000-000000000001",
			approved: true as const,
		};
		expect(
			verdictForReceipts({ manifest: input.manifest, receipts: [receipt], markerDecisionAttestation }).status,
		).toBe("pass");
		expect(
			verdictForReceipts({
				manifest: input.manifest,
				receipts: [receipt],
				markerDecisionAttestation: { ...markerDecisionAttestation, markerBytes: 1002 },
			}).failures.map(failure => failure.code),
		).toContain("marker-decision-attestation-invalid");
	});
	it("counts a stop once and uses all eligible compactions as the denominator", async () => {
		const input = await fixture();
		input.runs[0]!.accounting.wholeSessionRead = true;
		input.runs[0]!.accounting.reads.push(
			{ operation: 1, readId: 10, cause: "hook", whole: true, allowed: true, bytes: 500, fetches: 1, ranges: [] },
			{ operation: 1, readId: 11, cause: "hook", whole: true, allowed: true, bytes: 500, fetches: 1, ranges: [] },
		);
		expect(await failureCodes(input)).toContain("whole-read-rate");
	});
	it("permits exactly one unique whole-read stop among twenty eligible compactions", async () => {
		const input = await fixture();
		const prototype = input.runs[0]!;
		input.manifest.purpose = "acceptance";
		for (let k = 2; k <= 20; k++) {
			input.manifest.stops.push({ ...stop(k), comparison: k <= 10, cards: k === 2 ? 1 : 0 });
			const events: ReplayEvent[] = prototype.events.map(event =>
				event.kind === "open"
					? { ...event, process: k + 1, stop: k, recordId: `record-${k}` }
					: { ...event, process: k + 1, stop: k },
			);
			input.runs.push({
				result: { ...prototype.result, process: k + 1, stop: k },
				events,
				accounting: { ...prototype.accounting, stop: k, reads: [...prototype.accounting.reads] },
			});
		}
		input.manifest.comparisonStops = Array.from({ length: 10 }, (_, index) => index + 1);
		prototype.accounting.wholeSessionRead = true;
		prototype.accounting.reads.push(
			{ operation: 50, readId: 100, cause: "hook", whole: true, allowed: true, bytes: 500, fetches: 1, ranges: [] },
			{ operation: 50, readId: 101, cause: "hook", whole: true, allowed: true, bytes: 500, fetches: 1, ranges: [] },
		);
		const allowed = await verdictForReplay(input);
		expect(allowed).toMatchObject({ eligibleCompactions: 20, wholeReadCompactions: 1 });
		expect(allowed.failures.map(failure => failure.code)).not.toContain("whole-read-rate");
		input.runs.find(run => run.result.stop === 2)!.accounting.wholeSessionRead = true;
		expect(await failureCodes(input)).toContain("whole-read-rate");
	});
	it("does not count the full reference or post-idle compaction exception in the one-in-twenty numerator", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		const base = partial.events[0]!;
		input.runs[1]!.accounting.wholeSessionRead = true;
		const wholeRead: StorageEvent = {
			process: base.process,
			stop: base.stop,
			way: base.way,
			order: 1000,
			phase: "compaction",
			operation: base.operation,
			elapsedMs: base.elapsedMs,
			rssBytes: base.rssBytes,
			kind: "storage",
			point: "begin",
			readId: 88,
			method: "readText",
			path: input.manifest.work.path,
			requested: null,
		};
		partial.events = [...partial.events, wholeRead];
		partial.accounting.wholeSessionRead = true;
		partial.accounting.reads.push({
			operation: 1,
			readId: 88,
			cause: "native-replay-through",
			whole: true,
			allowed: true,
			bytes: 500,
			fetches: 1,
			ranges: [],
		});
		const verdict = await verdictForReplay(input);
		expect(verdict.wholeReadCompactions).toBe(0);
		expect(verdict.failures.map(failure => failure.code)).not.toContain("whole-read-rate");
	});
	it.each(["old-retain", "missing-user", "claim-scope", "claim-endpoint", "marker-operation"] as const)(
		"rejects %s as current-turn retain proof",
		async control => {
			const input = await fixture();
			const run = input.runs[0]!;
			if (control === "missing-user")
				run.events = run.events.filter(event => event.kind !== "write" || event.entryType !== "message");
			if (control === "old-retain") {
				const file = path.join(input.manifest.runDir, "old-retain");
				await Bun.write(file, '{"text":"turn","operation_id":"old-operation"}');
				run.events = run.events.map(event =>
					event.kind === "request" && event.requestKind === "retain"
						? { ...event, bodyFile: file, bodyDigest: sha256('{"text":"turn","operation_id":"old-operation"}') }
						: event,
				);
			}
			if (control === "claim-scope" || control === "claim-endpoint") {
				const claim = run.events.find(
					event => event.kind === "write" && event.entryType === "hindsight_append_pending",
				);
				if (claim?.kind !== "write" || !claim.entryFile) throw new Error("fixture-claim-missing");
				const entry = (await Bun.file(claim.entryFile).json()) as {
					data: { scopeCodes: number[]; lastEntryCodes: number[] };
				};
				if (control === "claim-scope") entry.data.scopeCodes = codes("wrong");
				else entry.data.lastEntryCodes = codes("old-entry");
				await Bun.write(claim.entryFile, JSON.stringify(entry));
			}
			if (control === "marker-operation") {
				const marker = run.events.find(event => event.kind === "write" && event.entryType === "hindsight_append");
				if (marker?.kind !== "write" || !marker.entryFile) throw new Error("fixture-marker-missing");
				const entry = (await Bun.file(marker.entryFile).json()) as { data: { lastOperationCodes: number[] } };
				entry.data.lastOperationCodes = codes("old-operation");
				await Bun.write(marker.entryFile, JSON.stringify(entry));
			}
			const failures = await failureCodes(input);
			expect(failures).toContain(
				control === "marker-operation"
					? "turn-marker-invalid"
					: control === "missing-user"
						? "new-user-write-missing"
						: "retain-not-current-turn",
			);
		},
	);
	it("accepts the resend that finishes the stop's unfinished earlier-mode record before the turn's own claim", async () => {
		const input = await fixture();
		await recordedFinish(input);
		expect(await failureCodes(input)).toEqual([]);
	});
	it.each(["marker-entry", "after-own-claim", "no-own-retain"] as const)(
		"rejects a recorded record's finish with %s",
		async control => {
			const input = await fixture();
			await recordedFinish(
				input,
				control === "marker-entry"
					? { named: "other-entry" }
					: control === "after-own-claim"
						? {
								at: event =>
									event.kind === "request" &&
									event.requestKind === "retain" &&
									event.requestId === 3 &&
									event.point === "sent",
							}
						: {},
			);
			if (control === "no-own-retain")
				for (const run of input.runs)
					run.events = run.events.filter(event => event.kind !== "request" || event.requestId !== 3);
			expect(await failureCodes(input)).toContain("retain-not-current-turn");
		},
	);
	it("accepts the resend of the stop's unfinished append claim with that claim's operation, then the turn's own retain", async () => {
		const input = await fixture();
		await recordedFinish(input, { append: { sent: "recorded-operation" } });
		expect(await failureCodes(input)).toEqual([]);
	});
	it("rejects the resend of the stop's unfinished append claim with another operation", async () => {
		const input = await fixture();
		await recordedFinish(input, { append: { sent: "other-operation" } });
		// Neither the resend nor the marker completing the recorded claim is then the finish.
		const failures = await failureCodes(input);
		expect(failures).toContain("retain-not-current-turn");
		expect(failures).toContain("turn-marker-invalid");
	});
	it("preserves evaluated proof after raw snapshots are deleted and rejects receipt corruption", async () => {
		const input = await fixture();
		const receipt = await evaluateReplayStop({ ...input, stop: 1 });
		expect(receipt.failures).toEqual([]);
		const request = input.runs[0]!.events.find(event => event.kind === "request" && event.requestKind === "retain");
		if (request?.kind !== "request" || !request.bodyFile) throw new Error("fixture-request-missing");
		await fs.rm(request.bodyFile);
		const finalInput = {
			manifest: input.manifest,
			receipts: [JSON.parse(JSON.stringify(receipt)) as typeof receipt],
		};
		expect(verdictForReceipts(finalInput).status).toBe("pass");
		expect(reportForReceipts(finalInput, verdictForReceipts(finalInput))[0]).toMatchObject({
			status: "pass",
			qualifying: false,
		});
		const corrupted = { ...receipt, wholeSessionRead: true };
		expect(
			verdictForReceipts({ manifest: input.manifest, receipts: [corrupted] }).failures.map(failure => failure.code),
		).toContain("receipt-binding-invalid");
	});
	it("rejects another manifest purpose, source, missing stop and duplicate receipt", async () => {
		const input = await fixture();
		const receipt = await evaluateReplayStop({ ...input, stop: 1 });
		expect(
			verdictForReceipts({
				manifest: { ...input.manifest, purpose: "acceptance" },
				receipts: [receipt],
			}).failures.map(failure => failure.code),
		).toContain("receipt-binding-invalid");
		expect(
			verdictForReceipts({
				manifest: { ...input.manifest, source: { ...input.manifest.source, sha256: sha256("other") } },
				receipts: [receipt],
			}).failures.map(failure => failure.code),
		).toContain("receipt-binding-invalid");
		expect(
			verdictForReceipts({ manifest: input.manifest, receipts: [] }).failures.map(failure => failure.code),
		).toContain("stop-receipt-missing");
		expect(
			verdictForReceipts({ manifest: input.manifest, receipts: [receipt, receipt] }).failures.map(
				failure => failure.code,
			),
		).toContain("receipt-stop-invalid-or-duplicate");
	});
	it("runs explicit process smoke without a compaction proof but cannot hide compaction evidence there", async () => {
		const input = await fixture();
		input.manifest.smokeStage = "process";
		input.compactions = [];
		const receipt = await evaluateReplayStop({ ...input, stop: 1 });
		expect(receipt).toMatchObject({ failures: [], compared: true, compactionVerified: false });
		expect(verdictForReceipts({ manifest: input.manifest, receipts: [receipt] }).status).toBe("pass");
		const base = input.runs[0]!.events[0]!;
		input.runs[0]!.events = [
			...input.runs[0]!.events,
			{
				...base,
				order: 1000,
				phase: "compaction",
				kind: "compaction",
				point: "begin",
				trigger: "threshold",
				method: "soft",
			},
		];
		expect((await evaluateReplayStop({ ...input, stop: 1 })).failures.map(failure => failure.code)).toContain(
			"process-smoke-compaction-unexpected",
		);
	});
	it("reports a saved receipt through the real CLI after raw cleanup and refuses corrupt input", async () => {
		const input = await fixture();
		const receipt = await evaluateReplayStop({ ...input, stop: 1 });
		const saved = { manifest: input.manifest, receipts: [receipt] };
		const inputFile = path.join(input.manifest.runDir, "replay-input.json");
		const verdictFile = path.join(input.manifest.runDir, "verdict.json");
		await Bun.write(inputFile, JSON.stringify(saved));
		await Bun.write(verdictFile, JSON.stringify(verdictForReceipts(saved)));
		const rawRequest = input.runs[0]!.events.find(
			event => event.kind === "request" && event.requestKind === "retain",
		);
		if (rawRequest?.kind !== "request" || !rawRequest.bodyFile) throw new Error("fixture-request-missing");
		await fs.rm(rawRequest.bodyFile);
		const child = Bun.spawn(["sh", path.join(import.meta.dir, "report.sh"), input.manifest.runDir], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const output = await new Response(child.stdout).text();
		const error = await new Response(child.stderr).text();
		expect(await child.exited).toBe(0);
		expect(error).toBe("");
		const first = JSON.parse(output.split("\n")[0]!) as { kind: string; qualifying: boolean; status: string };
		expect(first).toMatchObject({ kind: "verdict", qualifying: false, status: "pass" });
		await Bun.write(inputFile, "{");
		const wrong = Bun.spawn(["sh", path.join(import.meta.dir, "report.sh"), input.manifest.runDir], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const wrongOutput = await new Response(wrong.stdout).text();
		const wrongError = await new Response(wrong.stderr).text();
		expect(await wrong.exited).toBe(1);
		expect(wrongOutput).toBe("");
		expect(JSON.parse(wrongError)).toMatchObject({
			code: "verdict-input-invalid",
			digest: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
	}, 60_000);
	it("reports a development control run's saved input and verdict through the real CLI, and refuses that input without its baseline receipts", async () => {
		const input = await fixture();
		const run: ReplayRunIdentity = { ...finalRun(), control: "range-from-zero", developmentSubset: [1] };
		const clean = await evaluateReplayStop({ ...input, stop: 1, run: finalRun() });
		const { receiptDigest: _bound, ...body } = {
			...(await evaluateReplayStop({ ...input, stop: 1, run })),
			failures: [{ code: "database-part-outside-permission", stop: 1, way: "partial" as const, call: "read:7" }],
		};
		const saved = {
			manifest: input.manifest,
			receipts: [{ ...body, receiptDigest: sha256(JSON.stringify(body)) }],
			baselineReceipts: [clean],
			generatedReceipt: generatedReceipt(input.manifest, run, []),
		};
		const verdict = verdictForReceipts(saved);
		expect(verdict).toMatchObject({ developmentSubset: [1], status: "fail", control: { counted: true } });
		const inputFile = path.join(input.manifest.runDir, "replay-input.json");
		await Bun.write(inputFile, JSON.stringify(saved));
		await Bun.write(path.join(input.manifest.runDir, "verdict.json"), JSON.stringify(verdict));
		const child = Bun.spawn(["sh", path.join(import.meta.dir, "report.sh"), input.manifest.runDir], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const output = await new Response(child.stdout).text();
		expect(await new Response(child.stderr).text()).toBe("");
		// A control run's own codes are among its verdict's failures, so its report exits as a failed verdict does.
		expect(await child.exited).toBe(1);
		expect(JSON.parse(output.split("\n")[0]!)).toMatchObject({
			kind: "verdict",
			status: "fail",
			digest: sha256(JSON.stringify(verdict)),
			control: { counted: true },
		});
		// A saved input that leaves out what the saved verdict was decided from is refused, not reported.
		const { baselineReceipts: _left, ...withoutBaseline } = saved;
		await Bun.write(inputFile, JSON.stringify(withoutBaseline));
		const partial = Bun.spawn(["sh", path.join(import.meta.dir, "report.sh"), input.manifest.runDir], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await new Response(partial.stdout).text()).toBe("");
		expect(JSON.parse(await new Response(partial.stderr).text())).toMatchObject({
			code: "verdict-input-invalid",
			digest: sha256("saved-verdict-mismatch"),
		});
		expect(await partial.exited).toBe(1);
	}, 60_000);
	it("does not let a smoke result qualify as the ten-stop acceptance check", async () => {
		const input = await fixture();
		input.manifest.purpose = "acceptance";
		expect(await failureCodes(input)).toContain("acceptance-comparisons-incomplete");
		input.manifest.purpose = "smoke";
		const verdict = await verdictForReplay(input);
		expect(reportForReplay(input, verdict)[0]).toMatchObject({ purpose: "smoke", qualifying: false, status: "pass" });
	});
	it("requires the full comparison even for a one-stop smoke", async () => {
		const input = await fixture();
		input.runs = input.runs.filter(run => run.result.way === "partial");
		expect(await failureCodes(input)).toContain("comparison-run-missing-or-duplicate");
	});
	it.each([
		["records no service evidence", null, "service-evidence-missing"],
		[
			"had a request refused by the refusing proxy",
			{ proxyRefusals: [{ digest: sha256("refused"), bytes: 7 }] },
			"proxy-refused",
		],
	] satisfies [string, ReplayServiceEvidence | null, string][])(
		"fails a way whose services %s",
		async (_name, services, code) => {
			const input = await fixture();
			expect(await failureCodes(input)).not.toContain(code);
			input.runs[1]!.result = { ...input.runs[1]!.result, services };
			expect(await failureCodes(input)).toContain(code);
		},
	);
	it("accepts a record of exactly the writer's cap and refuses one byte more", async () => {
		const input = await fixture();
		input.manifest.stops[0]!.recordBytes = 262_144;
		expect(await failureCodes(input)).not.toContain("manifest-record-invalid");
		input.manifest.stops[0]!.recordBytes = 262_145;
		expect(await failureCodes(input)).toContain("manifest-record-invalid");
	});
	it.each([
		["the capability probe's evidence", "capability-probe", "capability-probe-evidence-missing"],
		["the get_state request", "get-state", "startup-evidence-missing"],
	] as const)("fails a way missing %s", async (_name, status, code) => {
		const input = await fixture();
		expect(await failureCodes(input)).not.toContain(code);
		input.runs[0]!.events = input.runs[0]!.events.filter(event => event.kind !== "status" || event.name !== status);
		expect(await failureCodes(input)).toContain(code);
	});
	it.each([
		[
			"a connection the network guard refused",
			{ kind: "status", name: "network-refused", ok: false },
			"network-refused",
		],
		[
			"a request no stand-in answers",
			{
				kind: "request",
				service: "hindsight",
				requestKind: "unregistered",
				requestId: 99,
				bodyFile: null,
				bodyDigest: sha256(""),
				probe: false,
				turnOwned: true,
				point: "error",
				refused: true,
			},
			"request-refused",
		],
	] as const)("fails a way with %s", async (_name, event, code) => {
		const input = await fixture();
		expect(await failureCodes(input)).not.toContain(code);
		const last = input.runs[0]!.events.at(-1)!;
		input.runs[0]!.events = [
			...input.runs[0]!.events,
			{
				process: 1,
				stop: 1,
				way: "partial",
				phase: "turn",
				operation: 1,
				order: last.order + 1,
				elapsedMs: 0,
				rssBytes: 0,
				...event,
			} as ReplayEvent,
		];
		expect(await failureCodes(input)).toContain(code);
	});
	it("refuses an acceptance manifest without the recorded replay overlay, with an empty reason or with another catalog", async () => {
		const input = await fixture();
		input.manifest.purpose = "acceptance";
		delete input.manifest.smokeStage;
		expect(await failureCodes(input)).toContain("replay-overlay-missing");
		input.manifest.replayOverlay = {
			...replayDiscoveryOverlay(input.manifest.stops.map(item => item.model)),
			reason: " ",
		};
		expect(await failureCodes(input)).toContain("replay-overlay-missing");
		input.manifest.replayOverlay.reason = "dispatch://INFRA-7923/comment/5544e3b4-562a-48fc-b536-c236366da3d2";
		expect(await failureCodes(input)).not.toContain("replay-overlay-missing");
		const key = replayModelKey(input.manifest.stops[0]!.model);
		input.manifest.replayOverlay.modelsDevCatalogs[key] = "0".repeat(64);
		expect(await failureCodes(input)).toContain("replay-overlay-missing");
	});
	it("fails a way whose stored session holds bytes no committed write accounts for, or that was never read back", async () => {
		const input = await fixture();
		expect(await failureCodes(input)).not.toContain("stored-bytes-unaccounted");
		input.runs[1]!.result = { ...input.runs[1]!.result, storedBytes: "unaccounted" };
		expect(await failureCodes(input)).toContain("stored-bytes-unaccounted");
		const { storedBytes: _, ...unchecked } = input.runs[0]!.result;
		input.runs[0]!.result = unchecked;
		expect(await failureCodes(input)).toContain("stored-bytes-unchecked");
	});
	it("refuses a stop whose model is not the descriptor its recorded serving message names", async () => {
		const input = await fixture();
		expect(await failureCodes(input)).not.toContain("manifest-model-source-invalid");
		const first = input.manifest.stops[0]!;
		input.manifest.stops[0] = { ...first, model: { ...first.model, name: `${first.model.name} (changed)` } };
		expect(await failureCodes(input)).toContain("manifest-model-source-invalid");
	});
	it("fails a turn whose listener answers were held past the limit with no completion request", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		const last = partial.events.at(-1)!;
		expect(await failureCodes(input)).not.toContain("listener-hold-expired");
		partial.events = [
			...partial.events,
			{
				process: last.process,
				stop: last.stop,
				way: last.way,
				order: last.order + 1,
				phase: "turn",
				operation: last.operation,
				elapsedMs: last.elapsedMs,
				rssBytes: last.rssBytes,
				kind: "status",
				name: "listener-hold-expired",
				ok: false,
				count: 1,
			},
		];
		expect(await failureCodes(input)).toContain("listener-hold-expired");
	});
	it("joins a statement to its storage read when it runs in the read's operation or a child of it", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		const tagged = partial.events.map(event =>
			event.kind === "storage" && event.readId === 9 ? { ...event, joinTag: "read:9" } : event,
		);
		const begin = tagged.find(event => event.kind === "storage" && event.readId === 9 && event.point === "begin")!;
		const statement = (operation: number, parentOperation: number | undefined): DatabaseEvent => ({
			process: begin.process,
			stop: begin.stop,
			way: begin.way,
			order: begin.order + 0.5,
			phase: begin.phase,
			operation,
			parentOperation,
			elapsedMs: begin.elapsedMs,
			rssBytes: begin.rssBytes,
			kind: "database",
			point: "statement",
			connection: 1,
			execution: 1,
			reservation: 1,
			ordinal: 1,
			joinTag: "read:9",
			backendPid: 4242,
			readId: 9,
			sqlDigest: sha256("select"),
			queryKind: "readSlices",
			path: input.manifest.work.path,
		});
		partial.events = [...tagged, statement(52, begin.operation)].sort((a, b) => a.order - b.order);
		expect(await failureCodes(input)).not.toContain("database-operation-mismatch");
		partial.events = [...tagged, statement(60, undefined)].sort((a, b) => a.order - b.order);
		expect(await failureCodes(input)).toContain("database-operation-mismatch");
	});
	it("accepts a partial append that read no storage, as one whose window starts after the cut reads memory", async () => {
		const input = await fixture();
		input.runs[0]!.events = input.runs[0]!.events.filter(event => event.kind !== "storage" || event.readId !== 9);
		input.runs[0]!.accounting.reads = [];
		expect(await failureCodes(input)).toEqual([]);
	});
	it("fails a partial way that ran no append operation", async () => {
		const input = await fixture();
		input.runs[0]!.events = input.runs[0]!.events.filter(
			event => event.kind !== "operation" || event.name !== "hindsight.append",
		);
		expect(await failureCodes(input)).toContain("append-read-evidence-missing");
	});
	it("fails append storage reads made without a confirmed lease", async () => {
		const input = await fixture();
		replaceEvent(
			input,
			event => event.kind === "claim" && event.point === "before-read",
			event => (event.kind !== "claim" ? event : { ...event, confirmed: false }),
		);
		expect(await failureCodes(input)).toContain("append-lease-unconfirmed");
	});
	it.each([
		["read no storage", null],
		["read only the document's claims", "document-claims"],
	] as const)("fails the held-position-before-cut stop when its partial append %s", async (_control, cause) => {
		const input = await fixture();
		input.manifest.stops[0]!.selectionReasons = ["held-position-before-cut"];
		const partial = input.runs[0]!;
		partial.accounting.reads = partial.accounting.reads.map(read => ({ ...read, cause: "position-stream" }));
		expect(await failureCodes(input)).not.toContain("append-stretch-not-streamed");
		if (cause === null) {
			partial.events = partial.events.filter(event => event.kind !== "storage" || event.readId !== 9);
			partial.accounting.reads = [];
		} else partial.accounting.reads = partial.accounting.reads.map(read => ({ ...read, cause }));
		expect(await failureCodes(input)).toContain("append-stretch-not-streamed");
	});
	it("names the append's counted whole read, not a named line it read first, as the unstreamed stretch's call", async () => {
		const input = await fixture();
		input.manifest.stops[0]!.selectionReasons = ["held-position-before-cut"];
		const partial = input.runs[0]!;
		const named = partial.events.filter(event => event.kind === "storage" && event.readId === 9);
		const last = named.at(-1)!;
		const after = partial.events.indexOf(last) + 1;
		partial.events = [
			...partial.events.slice(0, after),
			...named.map((event, offset) =>
				event.kind === "storage" ? { ...event, readId: 10, order: last.order + (offset + 1) / 10 } : event,
			),
			...partial.events.slice(after),
		];
		partial.accounting.reads = [
			{ ...partial.accounting.reads[0]!, cause: "named-line" },
			{ ...partial.accounting.reads[0]!, readId: 10, cause: "reducer-read", whole: true },
		];
		const failure = (await verdictForReplay(input)).failures.find(
			item => item.code === "append-stretch-not-streamed",
		);
		expect(failure?.call).toBe("read:10");
	});
	it("reports each way's append with its reads, bytes, database fetches, windows, time, memory and mismatches", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		partial.accounting.reads = partial.accounting.reads.map(read => ({ ...read, cause: "position-stream" }));
		const full = input.runs[1]!;
		full.accounting.reads = partial.accounting.reads.map(read => ({ ...read, cause: "document-claims" }));
		// Within the append's storage call: one part row it fetched, at a higher resident set, and a stream mismatch.
		const yielded = partial.events.findIndex(event => event.kind === "storage" && event.point === "yield");
		const at = partial.events[yielded]!;
		const within = {
			process: 1,
			stop: 1,
			way: "partial" as const,
			phase: "turn" as const,
			operation: 51,
			parentOperation: 50,
			elapsedMs: at.elapsedMs,
		};
		partial.events = [
			...partial.events.slice(0, yielded + 1),
			{
				...within,
				order: at.order + 0.25,
				rssBytes: 300,
				kind: "database",
				point: "row",
				connection: 1,
				execution: 1,
				reservation: 1,
				ordinal: 1,
				joinTag: "join",
				backendPid: 1,
				readId: 9,
				sqlDigest: sha256("select"),
				queryKind: "chunks",
				path: input.manifest.work.path,
				row: 0,
				source: "part",
				payloads: [{ column: "bytes", range: { start: 500, bytes: 100 }, digest: sha256("part"), wireBytes: 100 }],
			},
			{
				...within,
				order: at.order + 0.5,
				rssBytes: 100,
				kind: "status",
				name: "stream-mismatch",
				ok: false,
				readId: 9,
			},
			...partial.events.slice(yielded + 1),
		];
		const order = (run: typeof partial, point: "begin" | "end") =>
			run.events.find(event => event.kind === "operation" && event.operation === 50 && event.point === point)!
				.elapsedMs;
		const rows = reportForReplay(input, await verdictForReplay(input)).filter(
			row => Reflect.get(row, "kind") === "append-reads",
		);
		expect(rows).toEqual([
			{
				kind: "append-reads",
				process: 1,
				stop: 1,
				way: "partial",
				streamed: true,
				reads: 1,
				bytes: 100,
				causes: { "position-stream": { reads: 1, bytes: 100 } },
				databasePayloadBytes: 100,
				databaseFetches: 1,
				windows: [{ start: 500, bytes: 100 }],
				elapsedMs: order(partial, "end") - order(partial, "begin"),
				peakRssBytes: 300,
				streamMismatches: 1,
			},
			{
				kind: "append-reads",
				process: 2,
				stop: 1,
				way: "full",
				streamed: false,
				reads: 1,
				bytes: 100,
				causes: { "document-claims": { reads: 1, bytes: 100 } },
				databasePayloadBytes: 0,
				databaseFetches: 0,
				windows: [],
				elapsedMs: order(full, "end") - order(full, "begin"),
				peakRssBytes: 100,
				streamMismatches: 0,
			},
		]);
	});
	it("posts each read with the reducer that started it, its time and its peak memory, and the run's compaction sizes", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		replaceEvent(
			input,
			event => event.kind === "operation" && event.operation === 50 && event.point === "begin",
			event => (event.kind === "operation" ? { ...event, reducer: "core.memory-transcript" } : event),
		);
		partial.events = partial.events.map(event =>
			event.kind === "storage" && event.point === "yield" ? { ...event, rssBytes: 400 } : event,
		);
		partial.result.compactionRecordSizes = { recordBytes: 1000, idSetBytes: 10, cardTimesBytes: 20 };
		const rows = reportForReplay(input, await verdictForReplay(input));
		const begin = partial.events.find(event => event.kind === "storage" && event.point === "begin")!;
		const end = partial.events.find(event => event.kind === "storage" && event.point === "end")!;
		expect(rows.find(row => Reflect.get(row, "kind") === "read")).toMatchObject({
			readId: 9,
			reducer: "core.memory-transcript",
			elapsedMs: end.elapsedMs - begin.elapsedMs,
			peakRssBytes: 400,
		});
		expect(
			rows.find(row => Reflect.get(row, "kind") === "process" && Reflect.get(row, "way") === "partial"),
		).toMatchObject({ compactionRecordBytes: 1000, compactionIdSetBytes: 10, compactionCardTimesBytes: 20 });
	});
	it.each(["partial", "full"] as const)(
		"rejects actual %s guard-branch provenance even without a familiar reason",
		async way => {
			const input = await fixture();
			const run = input.runs.find(item => item.result.way === way)!;
			run.events = run.events.map(event =>
				event.kind === "storage"
					? { ...event, guard: "digest" as const, reason: sha256("unfamiliar-guard-message") }
					: event,
			);
			expect(await failureCodes(input)).toContain("admission-guard");
		},
	);
	it.each([
		"event-order",
		"event-process",
		"database-drop",
		"guard-load",
		"scope-count",
		"target-digest",
		"body-digest",
		"marker-scope",
		"marker-union",
		"unexplained-throw",
		"stream-fallback",
		"database-join",
	] as const)("rejects the %s independent control", async control => {
		const input = await fixture();
		const run = input.runs[0]!;
		if (control === "event-order")
			replaceEvent(
				input,
				event => event.order === 2,
				event => ({ ...event, order: 1 }),
			);
		if (control === "event-process")
			replaceEvent(
				input,
				event => event.order === 2,
				event => ({ ...event, process: 99 }),
			);
		if (control === "database-drop") run.result.databaseDropped = false;
		if (control === "scope-count")
			replaceEvent(
				input,
				event => event.kind === "status" && event.name === "scope",
				event => (event.kind !== "status" ? event : { ...event, count: 2 }),
			);
		if (control === "target-digest" || control === "body-digest")
			replaceEvent(
				input,
				event => event.kind === "request" && event.requestKind === "retain",
				event =>
					event.kind !== "request"
						? event
						: control === "target-digest"
							? { ...event, pathDigest: sha256("wrong") }
							: { ...event, bodyDigest: sha256("wrong") },
			);
		if (control === "marker-scope" || control === "marker-union") {
			const marker = run.events.find(event => event.kind === "write" && event.entryType === "hindsight_append");
			if (marker?.kind !== "write" || !marker.entryFile) throw new Error("fixture-marker-missing");
			const value = (await Bun.file(marker.entryFile).json()) as {
				data: { scopeCodes: number[]; entities?: unknown; entityClaims?: number };
			};
			if (control === "marker-scope") value.data.scopeCodes = codes("other");
			else {
				delete value.data.entities;
				delete value.data.entityClaims;
			}
			await Bun.write(marker.entryFile, JSON.stringify(value));
		}
		const base = run.events[0]!;
		if (control === "guard-load")
			run.events = [
				...run.events,
				{ ...base, order: 1001, kind: "load", point: "begin", loadId: 70, reason: sha256("clock before record") },
			];
		if (control === "unexplained-throw" || control === "stream-fallback") {
			const injected: ReplayEvent =
				control === "unexplained-throw"
					? { ...base, kind: "throw", errorId: 99, caller: "private-caller", reason: "private-reason", order: 1.5 }
					: { ...base, kind: "status", name: "stream-mismatch", ok: true, readId: 900, order: 1.5 };
			run.events = [...run.events.slice(0, 1), injected, ...run.events.slice(1)].map((event, index) => ({
				...event,
				order: index + 1,
			}));
		}
		if (control === "database-join")
			run.events = [
				...run.events,
				{
					...base,
					order: 1001,
					kind: "database",
					point: "row",
					connection: 1,
					execution: 1,
					reservation: 1,
					ordinal: 1,
					joinTag: null,
					backendPid: 1,
					sqlDigest: sha256("select"),
					queryKind: "range",
					path: input.manifest.work.path,
					source: "part",
					readId: 9,
				},
			];
		expect((await verdictForReplay(input)).status).toBe("fail");
	});
	it("keeps report rows free of raw reason, caller, log detail and unknown failure text", async () => {
		const input = await fixture();
		const run = input.runs[0]!;
		const base = run.events[0]!;
		run.events = [
			...run.events,
			{ ...base, order: 1001, kind: "throw", errorId: 99, caller: "private-caller", reason: "private-reason" },
			{ ...base, order: 1002, kind: "status", name: "spawn", ok: true, detail: "private-command-line" },
		];
		run.accounting.failures.push({ code: "private-error", stop: 1, path: "private-key", digest: "not-a-digest" });
		const verdict = await verdictForReplay(input);
		const printed = JSON.stringify(reportForReplay(input, verdict));
		for (const secret of [
			"private-caller",
			"private-reason",
			"private-command-line",
			"private-error",
			"private-key",
			"not-a-digest",
		])
			expect(printed).not.toContain(secret);
		expect(verdict.failures.find(failure => failure.code === "accounting-failure")?.digest).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("turn markers", () => {
	const markerData = (scope: string, fields: Record<string, unknown> = {}) => ({
		version: 1,
		scopeCodes: codes(scope),
		lastEntryCodes: codes("new-user"),
		documentCodes: codes("document"),
		lastOperationCodes: codes("operation"),
		openOperationCodes: [],
		replaceNext: false,
		refused: false,
		...fields,
	});
	const union = { entities: [{ text: "entity", type: "fact" }], entityClaims: 1 };
	const restating = (scope: string, fields: Record<string, unknown> = {}) =>
		markerData(scope, { lastOperationCodes: codes("earlier-operation"), ...fields });
	/** The fixture with each way's marker write replaced by one write of each of `markers`' data, in order. */
	async function withMarkers(markers: (scope: string) => object[]): Promise<ReplayVerdictInput> {
		const input = await fixture();
		const files: string[] = [];
		for (const [index, data] of markers(input.manifest.scope).entries()) {
			const file = path.join(input.manifest.runDir, `turn-marker-${index}`);
			await Bun.write(
				file,
				JSON.stringify({ type: "custom", id: `turn-marker-${index}`, customType: "hindsight_append", data }),
			);
			files.push(file);
		}
		for (const run of input.runs) {
			const at = run.events.findIndex(event => event.kind === "write" && event.entryType === "hindsight_append");
			const marker = run.events[at];
			if (marker?.kind !== "write") throw new Error("fixture-marker-missing");
			run.events = [
				...run.events.slice(0, at),
				...files.map((entryFile, index) => ({ ...marker, entryFile, entryId: `turn-marker-${index}` })),
				...run.events.slice(at + 1),
			].map((event, index) => ({ ...event, order: index + 1 }));
		}
		return input;
	}
	it("accepts a marker that restates the document's state before the turn's write marker", async () => {
		const input = await withMarkers(scope => [restating(scope), markerData(scope, union)]);
		expect(await failureCodes(input)).toEqual([]);
	});
	it("fails a turn whose marker naming its claim carries no entities", async () => {
		const input = await withMarkers(scope => [markerData(scope)]);
		expect(await failureCodes(input)).toContain("turn-write-marker-missing");
	});
	it("fails a marker whose entities come without their claim count", async () => {
		const input = await withMarkers(scope => [restating(scope), markerData(scope, { entities: union.entities })]);
		expect(await failureCodes(input)).toContain("turn-marker-invalid");
	});
	it("fails a turn whose only marker restates the document's state", async () => {
		const failures = await failureCodes(await withMarkers(scope => [restating(scope)]));
		expect(failures).toContain("turn-write-marker-missing");
		expect(failures).not.toContain("turn-marker-invalid");
	});
	it.each(["restating", "write"] as const)("fails a refused %s marker", async kind => {
		const input = await withMarkers(scope => [
			restating(scope, { refused: kind === "restating" }),
			markerData(scope, { ...union, refused: kind === "write" }),
		]);
		expect(await failureCodes(input)).toContain("turn-marker-invalid");
	});
});

describe("typed throw attribution", () => {
	const base = {
		process: 1,
		stop: 1,
		way: "partial" as const,
		phase: "turn" as const,
		operation: 7,
		elapsedMs: 1,
		rssBytes: 1,
	};
	const thrown: ReplayEvent = {
		...base,
		order: 1,
		kind: "throw",
		errorId: 40,
		caller: "getEntry",
		reason: sha256("fence"),
	};
	const load: ReplayEvent[] = [
		{ ...base, order: 2, kind: "load", point: "begin", loadId: 8, reason: sha256("fence"), causeErrorId: 40 },
		{ ...base, order: 3, kind: "load", point: "end", loadId: 8, reason: sha256("fence") },
	];
	it("links a throw to the successful load that receives its reason", () =>
		expect(attributeThrows([thrown, ...load], []).failures).toEqual([]));
	it("does not attribute an independent named load even when error identity is supplied", () => {
		const events = [
			thrown,
			...load.map(event => (event.kind === "load" ? { ...event, reason: sha256("independent hook") } : event)),
		];
		expect(attributeThrows(events, []).failures.map(failure => failure.code)).toContain("throw-unanswered");
	});
	it("rejects a swallowed throw and a failed load", () => {
		expect(attributeThrows([thrown], []).failures.map(failure => failure.code)).toContain("throw-unanswered");
		expect(
			attributeThrows(
				[
					thrown,
					load[0]!,
					{ ...base, order: 3, kind: "load", point: "error", loadId: 8, reason: sha256("fence"), errorId: 41 },
				],
				[],
			).failures.map(failure => failure.code),
		).toContain("throw-unanswered");
	});
	it("accepts an exact-error join only after the same running load completes", () => {
		const joined: ReplayEvent[] = [
			{ ...base, order: 0, kind: "load", point: "begin", loadId: 9, reason: sha256("other") },
			thrown,
			{ ...base, order: 2, kind: "load", point: "join", loadId: 9, reason: null, causeErrorId: 40 },
			{ ...base, order: 3, kind: "load", point: "end", loadId: 9, reason: null },
		];
		expect(attributeThrows(joined, []).failures).toEqual([]);
	});
	it("does not use temporal proximity or caller text as a causal link", () => {
		const unrelated: ReplayEvent[] = load.map(event =>
			event.kind === "load" ? { ...event, reason: null, causeErrorId: undefined } : event,
		);
		expect(attributeThrows([thrown, ...unrelated], []).failures.map(failure => failure.code)).toContain(
			"throw-unanswered",
		);
	});
	// A fence's load runs outside every operation, so no parent ties it to the reader's throw: only its cause does.
	it("answers a fence's throw by a load outside every operation only where the load names the throw as its cause", () => {
		const fence: ReplayEvent = { ...thrown, operation: 247 };
		const outside = load.map(event => ({ ...event, operation: 250 }));
		expect(attributeThrows([fence, ...outside], []).failures).toEqual([]);
		const causeless = outside.map(event => (event.kind === "load" ? { ...event, causeErrorId: undefined } : event));
		expect(attributeThrows([fence, ...causeless], []).failures.map(failure => failure.code)).toContain(
			"throw-unanswered",
		);
	});
	it("answers a reason-linked throw by its own successful reducer fallback, not another reader", () => {
		const events: ReplayEvent[] = [
			thrown,
			{
				...base,
				order: 2,
				kind: "storage",
				point: "begin",
				readId: 11,
				method: "readText",
				path: "/confined/session",
				requested: null,
				reason: sha256("fence"),
			},
			{
				...base,
				order: 3,
				kind: "storage",
				point: "end",
				readId: 11,
				method: "readText",
				path: "/confined/session",
				requested: null,
			},
		];
		const reads = [
			{
				operation: 7,
				readId: 11,
				cause: "fallback",
				whole: true,
				allowed: true,
				bytes: 100,
				fetches: 1,
				ranges: [],
			},
		];
		expect(attributeThrows(events, reads).links[0]).toMatchObject({ outcome: "fallback", readId: 11 });
		expect(attributeThrows(events, [{ ...reads[0]!, readId: 12 }]).failures.map(failure => failure.code)).toContain(
			"throw-unanswered",
		);
	});
});

describe("byte-preserving comparisons", () => {
	it("renames only registered minted UUIDs and UTF16 lists without sorting keys or dropping timing", () => {
		const id = "00000000-0000-4000-8000-000000000001";
		const map = new Map([[id, "written#0"]]);
		expect(
			new TextDecoder().decode(
				normalizeMintedBytes(
					new TextEncoder().encode(`{ "z":"${id}","codes":[${codes(id).join(", ")}],"duration":3,"a":1 }`),
					map,
				),
			),
		).toBe('{ "z":"written#0","codes":[119,114,105,116,116,101,110,35,48],"duration":3,"a":1 }');
		expect(
			new TextDecoder().decode(normalizeMintedBytes(new TextEncoder().encode('{"notMinted":"00100001"}'), map)),
		).toBe('{"notMinted":"00100001"}');
	});
	it("reports unknown short keys by full digest and uses JSON pointers for known fields", () => {
		const paths = diffJsonPointers({ messages: [{ secret: 1 }] }, { messages: [{ secret: 2 }] });
		expect(paths).toEqual([`/messages/0/sha256:${sha256("secret")}`]);
		expect(JSON.stringify(paths)).not.toContain("secret");
	});
	it("removes records only at the known live-context entry positions", () => {
		const entry = { type: "compaction", id: "c", parentId: "p", timestamp: "t", resume: { private: true } };
		const answer = { branch: { live: [entry], dispatchFirst: entry }, nested: entry };
		const result = withoutRecordsAtEntries(
			"pi-envoy.live-context",
			answer,
			new Map([["c", { parentId: "p", timestamp: "t" }]]),
		) as { branch: { live: { resume?: unknown }[] }; nested: { resume?: unknown } };
		expect(result.branch.live[0]!.resume).toBeUndefined();
		expect(result.nested.resume).toEqual({ private: true });
	});
	describe("the live context's compaction records", () => {
		const stored = { type: "compaction", id: "record-1", parentId: "cut", timestamp: "2026-12-01T00:00:00.000Z" };
		const compaction = { ...stored, summary: "summary", firstKeptEntryId: "kept" };
		const recorded = { ...stored, resume: { reducers: "record" }, summary: "summary", firstKeptEntryId: "kept" };
		const user = { type: "message", id: "user", parentId: "record-1", timestamp: "2026-12-01T00:01:00.000Z" };
		const answer = (entry: object, extra: object = {}) => ({
			branch: { live: [entry, user], dispatchFirst: entry, hasEarlier: true },
			...extra,
		});
		/** The comparison of a live-context read answering `partial` and `full`, where the session stores `stored` as stop 1's compaction. */
		async function liveContext(partial: unknown, full: unknown): Promise<string[]> {
			const input = await fixture();
			const line = input.manifest.stops[0]!.compaction;
			await Bun.write(
				input.manifest.work.path,
				`${" ".repeat(line.start)}${JSON.stringify(stored).padEnd(line.bytes - 1, " ")}\n`,
			);
			return readerComparison(input, "pi-envoy.live-context", [partial, full]);
		}
		it("passes answers that differ only by the stored compaction's record at the live entries and the Dispatch entry", async () => {
			expect(await liveContext(answer(recorded), answer(compaction))).toEqual([]);
		});
		it.each([
			[
				"outside the branch's entries",
				answer(recorded, { carried: recorded }),
				answer(compaction, { carried: compaction }),
			],
			[
				"on a compaction the session does not store",
				answer({ ...recorded, id: "other" }),
				answer({ ...compaction, id: "other" }),
			],
		])("fails a record %s", async (_place, partial, full) => {
			expect(await liveContext(partial, full)).toContain("reader-answer-mismatch");
		});
		it("fails another field of the stored compaction", async () => {
			expect(await liveContext(answer({ ...recorded, summary: "changed" }), answer(compaction))).toContain(
				"reader-answer-mismatch",
			);
		});
	});
	it("compares HTTP bytes and order, including key order, against independent body files", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		const full = {
			result: { ...partial.result, process: 2, way: "full" as const },
			events: partial.events.map(event => ({ ...event, process: 2, way: "full" as const })),
		};
		const otherFile = path.join(input.manifest.runDir, "other-body");
		await Bun.write(otherFile, '{"text":"different"}');
		full.events = full.events.map(event =>
			event.kind === "request" && event.requestKind === "retain"
				? { ...event, bodyFile: otherFile, bodyDigest: sha256('{"text":"different"}') }
				: event,
		);
		expect(
			(await compareReplayRuns({ manifest: input.manifest, stop: input.manifest.stops[0]!, partial, full })).map(
				failure => failure.code,
			),
		).toContain("request-body-mismatch");
	});
	it("names minted IDs by the written entry they are the id of, not the mint call or request text", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		const a = "00000000-0000-4000-8000-000000000001";
		const b = "00000000-0000-4000-8000-000000000002";
		const fileA = path.join(input.manifest.runDir, "write-a");
		const fileB = path.join(input.manifest.runDir, "write-b");
		await Bun.write(fileA, JSON.stringify({ id: a, parentId: b }));
		await Bun.write(fileB, JSON.stringify({ id: b, parentId: a }));
		const base = partial.events[0]!;
		const writes: WriteEvent[] = [
			{ ...base, order: 100, kind: "write", point: "mint", mintedId: b },
			{ ...base, order: 101, kind: "write", point: "mint", mintedId: a },
			{ ...base, order: 102, kind: "write", point: "entry", entryFile: fileA },
		];
		const fullWrites: WriteEvent[] = [
			{ ...base, process: 2, way: "full", order: 100, kind: "write", point: "mint", mintedId: a },
			{ ...base, process: 2, way: "full", order: 101, kind: "write", point: "mint", mintedId: b },
			{ ...base, process: 2, way: "full", order: 102, kind: "write", point: "entry", entryFile: fileB },
		];
		const requestA = path.join(input.manifest.runDir, "request-a");
		const requestB = path.join(input.manifest.runDir, "request-b");
		await Bun.write(requestA, JSON.stringify({ id: a }));
		await Bun.write(requestB, JSON.stringify({ id: b }));
		partial.events = [...partial.events, ...writes];
		partial.events = partial.events.map(event =>
			event.kind === "request" && event.service === "model"
				? { ...event, bodyFile: requestA, bodyDigest: sha256(JSON.stringify({ id: a })) }
				: event,
		);
		const full = {
			result: { ...partial.result, process: 2, way: "full" as const },
			events: [
				...input.runs[0]!.events.filter(event => event.order < 100).map(event =>
					event.kind === "request" && event.service === "model"
						? {
								...event,
								process: 2,
								way: "full" as const,
								bodyFile: requestB,
								bodyDigest: sha256(JSON.stringify({ id: b })),
							}
						: { ...event, process: 2, way: "full" as const },
				),
				...fullWrites,
			],
		};
		expect(
			(await compareReplayRuns({ manifest: input.manifest, stop: input.manifest.stops[0]!, partial, full })).filter(
				failure => failure.code === "provider-request-mismatch",
			),
		).toEqual([]);
	});
	it.each([
		["key order", '{"b":2,"a":1}', '{"a":1,"b":2}'],
		["whitespace", '{ "a":1}', '{"a":1}'],
		["duration", '{"duration":2}', '{"duration":3}'],
		["unminted id", '{"id":"00100001"}', '{"id":"00100002"}'],
	])("rejects unapproved %s normalization", async (_control, left, right) => {
		const input = await fixture();
		const partial = input.runs[0]!;
		const full = input.runs[1]!;
		const a = path.join(input.manifest.runDir, "bytes-a");
		const b = path.join(input.manifest.runDir, "bytes-b");
		await Bun.write(a, left!);
		await Bun.write(b, right!);
		partial.events = partial.events.map(event =>
			event.kind === "request" && event.requestKind === "retain"
				? { ...event, bodyFile: a, bodyDigest: sha256(left!) }
				: event,
		);
		full.events = full.events.map(event =>
			event.kind === "request" && event.requestKind === "retain"
				? { ...event, bodyFile: b, bodyDigest: sha256(right!) }
				: event,
		);
		expect(
			(await compareReplayRuns({ manifest: input.manifest, stop: input.manifest.stops[0]!, partial, full })).map(
				failure => failure.code,
			),
		).toContain("request-body-mismatch");
	});
	it("rejects reordered Hindsight requests even when their bodies are individually equal", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		const full = input.runs[1]!;
		const retained = partial.events.find(
			event => event.kind === "request" && event.requestKind === "retain" && event.point === "received",
		)!;
		const extra: ReplayEvent = {
			...retained,
			kind: "request",
			service: "hindsight",
			requestKind: "recall",
			requestId: 55,
			point: "received",
			probe: false,
			turnOwned: false,
			bodyFile: retained.kind === "request" ? retained.bodyFile : null,
			bodyDigest: retained.kind === "request" ? retained.bodyDigest : sha256(""),
			order: retained.order + 0.5,
		};
		partial.events = [...partial.events, extra].sort((a, b) => a.order - b.order);
		full.events = [...full.events, { ...extra, process: 2, way: "full" as const, order: retained.order - 0.5 }].sort(
			(a, b) => a.order - b.order,
		);
		expect(
			(await compareReplayRuns({ manifest: input.manifest, stop: input.manifest.stops[0]!, partial, full })).map(
				failure => failure.code,
			),
		).toContain("request-order-mismatch");
	});
	it.each(["provider", "marker-union", "reader-answer", "reader-parity", "request-target"] as const)(
		"rejects changed %s comparison surface",
		async control => {
			const input = await fixture();
			const partial = input.runs[0]!;
			const full = input.runs[1]!;
			const changed = path.join(input.manifest.runDir, "changed");
			await Bun.write(changed, control === "request-target" ? "/v1/other" : '{"different":true}');
			if (control === "provider")
				full.events = full.events.map(event =>
					event.kind === "request" && event.service === "model"
						? { ...event, bodyFile: changed, bodyDigest: sha256('{"different":true}') }
						: event,
				);
			if (control === "request-target")
				full.events = full.events.map(event =>
					event.kind === "request" && event.requestKind === "retain"
						? { ...event, targetFile: changed, pathDigest: sha256("/v1/other") }
						: event,
				);
			if (control === "marker-union")
				full.events = full.events.map(event =>
					event.kind === "write" && event.entryType === "hindsight_append"
						? { ...event, entryFile: changed }
						: event,
				);
			if (control === "reader-answer")
				full.events = full.events.map(event =>
					event.kind === "reader" && event.reader === "pi-legion.trial-journal" && event.point === "end"
						? { ...event, answerFile: changed }
						: event,
				);
			if (control === "reader-parity")
				full.events = full.events.filter(
					event => event.kind !== "reader" || event.reader !== "pi-legion.phase-stall",
				);
			const wanted =
				control === "provider"
					? "provider-request-mismatch"
					: control === "marker-union"
						? "marker-mismatch"
						: control === "reader-answer"
							? "reader-answer-mismatch"
							: control === "request-target"
								? "request-target-mismatch"
								: "reader-parity-mismatch";
			expect(
				(await compareReplayRuns({ manifest: input.manifest, stop: input.manifest.stops[0]!, partial, full })).map(
					failure => failure.code,
				),
			).toContain(wanted);
		},
	);
});

/** The pi-envoy entry `OMP_TEST_RESUME_EXTENSIONS` names, as the resume-record tests read it. */
const ENVOY = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "")
	.split(path.delimiter)
	.find(file => file.endsWith(path.join("pi-envoy", "extensions", "envoy.ts")));

/** pi-envoy's replay ledger reducer, as its `missed-messages` module's `replayLedgerReducer(fence)` builds it. */
interface ReplayLedgerReducer {
	init(): object;
	step(state: object, entry: object): void;
	bound(state: object, builtAt: number): object;
	read(state: object, now: number, query: "restore"): { ledger: unknown[]; omitted?: { slices: unknown[] } };
}

describe("replay ledger restore reads", () => {
	const LEDGER = "pi-envoy.replay-ledger";
	const state = { topics: ["issue:1"] };
	const ledger = [
		{ event_id: "event-1", at: 1 },
		{ event_id: "event-2", at: 2 },
	];
	const distinct = (failures: string[]) => [...new Set(failures)];
	it("fails a restore read that answers an entry the full ledger lacks", async () => {
		const partial = { state, ledger: [...ledger, { event_id: "event-9", at: 9 }] };
		expect(await readerComparison(await fixture(), LEDGER, [partial, { state, ledger }], "restore")).toEqual([
			"reader-ledger-entry-extra",
		]);
	});
	it("fails a restore read whose replay state differs from the full way's", async () => {
		const partial = { state: { topics: [] }, ledger };
		expect(
			distinct(await readerComparison(await fixture(), LEDGER, [partial, { state, ledger }], "restore")),
		).toEqual(["reader-answer-mismatch"]);
	});
	it("compares a whole read exactly, where a restore read checks the entries it left out", async () => {
		const answers = [
			{ state, ledger: ledger.slice(1) },
			{ state, ledger },
		] as const;
		expect(distinct(await readerComparison(await fixture(), LEDGER, answers, "whole"))).toEqual([
			"reader-answer-mismatch",
		]);
		expect(await readerComparison(await fixture(), LEDGER, answers, "restore")).toEqual([
			"reader-omission-uncovered",
		]);
	});
	it("fails a left-out entry when no pi-envoy tree is named to answer the read's omissions", async () => {
		const partial = { state, ledger: ledger.slice(1), omitted: { slices: [], uncertain: [] } };
		expect(await readerComparison(await fixture(), LEDGER, [partial, { state, ledger }], "restore")).toEqual([
			"reader-omission-module-missing",
		]);
	});
	it.skipIf(!ENVOY)(
		"passes a bounded restore read whose left-out entries pi-envoy's omissions hold, and fails it with a slice dropped",
		async () => {
			const now = 1_800_000_000_000;
			const compared = async (answers: readonly [unknown, unknown]) => {
				const input = await fixture();
				input.manifest.pluginEntries = [ENVOY!];
				input.manifest.stops[0]!.resumeAt = now;
				return readerComparison(input, LEDGER, answers, "restore");
			};
			const module = await missedMessagesOf([ENVOY!]);
			const factory: unknown = module === undefined ? undefined : Reflect.get(module, "replayLedgerReducer");
			if (typeof factory !== "function") throw new Error("replay-ledger-reducer-missing");
			// pi-envoy's own reducer type lives in its tree, which this package cannot import.
			const reducer = Reflect.apply(factory, undefined, [
				(reason: string) => new Error(reason),
			]) as ReplayLedgerReducer;
			const whole = reducer.init();
			for (let index = 0; index < 200; index++)
				reducer.step(whole, {
					type: "custom",
					customType: "envoy-replay-delivered",
					data: { event_id: `event-${index}`, at: now - (200 - index) * 15 * 60_000 },
				});
			const partial = reducer.read(reducer.bound(whole, now), now, "restore");
			const full = reducer.read(whole, now, "restore");
			const slices = partial.omitted?.slices ?? [];
			expect(slices.length).toBeGreaterThan(1);
			expect(partial.ledger.length).toBeLessThan(full.ledger.length);
			expect(await compared([partial, full])).toEqual([]);
			const dropped = { ...partial, omitted: { ...partial.omitted, slices: slices.slice(1) } };
			expect(await compared([dropped, full])).toContain("reader-omission-uncovered");
		},
	);
});

describe("minted ids named by entry kind", () => {
	const USER = "a0000001";
	const REPLY = "a0000002";
	const EXTRA = "a0000003";
	const PENDING = "b0000001";
	const MARKER = "d0000001";
	const CLAIM_UUID = "00000000-0000-4000-8000-0000c0000001";
	const CLAIM = CLAIM_UUID.slice(-8);
	const MINTED = [USER, REPLY, EXTRA, PENDING, MARKER, CLAIM, CLAIM_UUID];
	type Entry = { type: string; id: string; customType?: string; [field: string]: unknown };
	const message = (id: string): Entry => ({
		type: "message",
		id,
		message: { role: "user", content: [{ type: "text", text: "continue" }] },
	});
	const claim: Entry = { type: "custom", id: CLAIM, customType: "envoy_role_claim", data: { role: "implementer" } };
	const claimCarryingUuid: Entry = { ...claim, data: { role: "implementer", claimId: CLAIM_UUID } };
	const pending: Entry = {
		type: "custom",
		id: PENDING,
		customType: "hindsight_append_pending",
		data: { lastEntryCodes: codes(USER) },
	};
	const marker = (last: string, data: object = {}): Entry => ({
		type: "custom",
		id: MARKER,
		customType: "hindsight_append",
		data: { lastEntryCodes: codes(last), documentCodes: codes("document"), ...data },
	});
	/** The fixture with each way's entry writes replaced by its entries, written in the order given, after a mint event for each of `minted`. */
	async function withWrites(
		partialEntries: readonly Entry[],
		fullEntries: readonly Entry[],
		minted: readonly string[] = MINTED,
	): Promise<ReplayVerdictInput> {
		const input = await fixture();
		for (const [index, entries] of [partialEntries, fullEntries].entries()) {
			const run = input.runs[index]!;
			const base = {
				process: run.result.process,
				stop: 1,
				way: run.result.way,
				phase: "turn" as const,
				operation: 1,
				elapsedMs: 0,
				rssBytes: 0,
			};
			let order = 1000;
			const writes: WriteEvent[] = minted.map(mintedId => ({
				...base,
				order: order++,
				kind: "write",
				point: "mint",
				mintedId,
			}));
			for (const [position, entry] of entries.entries()) {
				const entryFile = path.join(input.manifest.runDir, `${run.result.way}-entry-${position}`);
				await Bun.write(entryFile, `${JSON.stringify(entry)}\n`);
				writes.push({
					...base,
					order: order++,
					kind: "write",
					point: "entry",
					entryFile,
					entryId: entry.id,
					entryType: entry.customType ?? entry.type,
					turnOwned: true,
				});
			}
			run.events = [...run.events.filter(event => event.kind !== "write"), ...writes];
		}
		return input;
	}
	async function comparison(input: ReplayVerdictInput): Promise<string[]> {
		return (
			await compareReplayRuns({
				manifest: input.manifest,
				stop: input.manifest.stops[0]!,
				partial: input.runs[0]!,
				full: input.runs[1]!,
			})
		).map(failure => failure.code);
	}
	it("passes byte-equal markers when another kind's entry is written before the turn in one way and after it in the other", async () => {
		expect(
			await comparison(
				await withWrites(
					[claim, message(USER), pending, marker(USER)],
					[message(USER), pending, marker(USER), claim],
				),
			),
		).toEqual([]);
	});
	it("compares a marker that only restates the document's state byte for byte, as it does the write marker", async () => {
		const restating = (operation: string): Entry => ({
			...marker(USER, { lastOperationCodes: codes(operation) }),
			id: "restating",
		});
		const turn = (operation: string) => [message(USER), pending, restating(operation), marker(USER)];
		expect(await comparison(await withWrites(turn("earlier"), turn("earlier")))).toEqual([]);
		expect(await comparison(await withWrites(turn("earlier"), turn("other")))).toContain("marker-mismatch");
	});
	it.each([
		[
			"names a different entry of the same kind",
			[message(USER), message(REPLY), pending, marker(USER)],
			[message(USER), message(REPLY), pending, marker(REPLY)],
		],
		[
			"writes entries of one kind in swapped order",
			[message(USER), message(REPLY), pending, marker(USER)],
			[message(REPLY), message(USER), pending, marker(USER)],
		],
		[
			"writes an extra entry of a kind",
			[message(USER), pending, marker(USER)],
			[message(EXTRA), message(USER), pending, marker(USER)],
		],
	])("fails markers when one way %s", async (_control, partialEntries, fullEntries) => {
		expect(await comparison(await withWrites(partialEntries, fullEntries))).toContain("marker-mismatch");
	});
	it("names a minted UUID by the entry its minted tail is the id of, wherever another carrier is written", async () => {
		const turn = [message(USER), pending, marker(USER, { claimId: CLAIM_UUID })];
		expect(await comparison(await withWrites([claimCarryingUuid, ...turn], [...turn, claimCarryingUuid]))).toEqual(
			[],
		);
	});
	it("fails a field that holds a minted UUID in one way and its minted tail in the other", async () => {
		const failures = await comparison(
			await withWrites(
				[claim, message(USER), pending, marker(USER, { claimId: CLAIM_UUID })],
				[claim, message(USER), pending, marker(USER, { claimId: CLAIM })],
			),
		);
		expect(failures).toContain("marker-mismatch");
	});
	it("keeps the bytes of a minted UUID that reaches no written entry, though its tail does", async () => {
		const other = "00000000-0000-4000-8000-0000c0000002";
		const input = await withWrites(
			[claim, message(USER), pending, marker(USER)],
			[{ ...claim, id: other.slice(-8) }, message(USER), pending, marker(USER)],
			[...MINTED, other, other.slice(-8)],
		);
		for (const [index, claimId] of [CLAIM_UUID, other].entries()) {
			const body = JSON.stringify({ claimId });
			const bodyFile = path.join(input.manifest.runDir, `retain-${index}`);
			await Bun.write(bodyFile, body);
			input.runs[index]!.events = input.runs[index]!.events.map(event =>
				event.kind === "request" && event.requestKind === "retain"
					? { ...event, bodyFile, bodyDigest: sha256(body) }
					: event,
			);
		}
		expect(await comparison(input)).toContain("request-body-mismatch");
	});
	it("refuses a minted tail that two minted UUIDs share", async () => {
		const entries = [claim, message(USER), pending, marker(USER)];
		expect(
			await comparison(await withWrites(entries, entries, [...MINTED, "11111111-1111-4111-8111-1111c0000001"])),
		).toEqual(["mint-evidence-invalid"]);
	});
});

describe("replay control runs and the final-run refusal", () => {
	/** The verdict of `input`'s one stop evaluated under `run`, its receipt kept. */
	async function verdictUnder(input: ReplayVerdictInput, run: ReplayRunIdentity) {
		const receipt = await evaluateReplayStop({ ...input, stop: 1, run });
		return { receipt, verdict: verdictForReceipts({ manifest: input.manifest, receipts: [receipt] }) };
	}
	/** `receipt` with `change`, bound again as an evaluation binds it. */
	function reseal(receipt: ReplayStopReceipt, change: Partial<ReplayStopReceipt>): ReplayStopReceipt {
		const { receiptDigest: _bound, ...body } = { ...receipt, ...change };
		return { ...body, receiptDigest: sha256(JSON.stringify(body)) };
	}
	/**
	 * The verdict of a `control` run of the fixture's stop whose receipt holds `failures`, counted whole reads on
	 * `wholeCalls` and the evidence `calls`, beside the stop's clean switch-off receipt unless `baseline` is false.
	 */
	async function controlRun(
		failures: ReplayFailure[],
		wholeCalls: string[],
		{
			baseline = true,
			control = "range-from-zero",
			calls = [],
		}: { baseline?: boolean; control?: string; calls?: ReplayCallEvidence[] } = {},
	) {
		const input = await fixture();
		const clean = (await verdictUnder(input, finalRun())).receipt;
		const controlled = await evaluateReplayStop({ ...input, stop: 1, run: { ...finalRun(), control } });
		const receipt = reseal(controlled, { failures, wholeCalls, calls, wholeSessionRead: wholeCalls.length > 0 });
		return verdictForReceipts({
			manifest: input.manifest,
			receipts: [receipt],
			baselineReceipts: baseline ? [clean] : [],
		});
	}
	const predicted = { code: "database-part-outside-permission", stop: 1, way: "partial" as const, call: "read:7" };
	const refused = (call: string) => ({ code: "accounting-read-refused", stop: 1, way: "partial" as const, call });
	const refusals = ["acceptance-control-set", "acceptance-tree-unclean", "control-commit-unexpected"];
	/**
	 * Has `input` replay an acceptance session of sixteen eligible stops, its comparison stops the check's own choice
	 * among them, under a replay overlay of their model.
	 */
	function acceptanceStops(input: ReplayVerdictInput): void {
		input.manifest.purpose = "acceptance";
		delete input.manifest.smokeStage;
		const held = {
			kind: "entry" as const,
			id: "held",
			line: { id: "held", index: 1, start: 10, bytes: 10, digest: "0".repeat(64) },
		};
		const stops = Array.from({ length: 16 }, (_, index) => ({
			...stop(index + 1),
			entryIndex: (index + 1) * 10,
			cards: index === 5 ? 1 : 0,
			position: { ...stop(index + 1).position, position: index === 3 ? held : { kind: "start" as const } },
		}));
		input.manifest.userEntryIndexes = [1, 5, 40, 41];
		input.manifest.stops = selectReplayStops(stops, input.manifest.userEntryIndexes);
		input.manifest.comparisonStops = input.manifest.stops.filter(item => item.comparison).map(item => item.k);
		input.manifest.replayOverlay = {
			...replayDiscoveryOverlay(stops.map(item => item.model)),
			reason: "dispatch://INFRA-7923/comment/5544e3b4-562a-48fc-b536-c236366da3d2",
		};
	}

	it("records the run in every receipt, the empty control value in a final run's", async () => {
		const input = await fixture();
		const { receipt, verdict } = await verdictUnder(input, finalRun());
		expect(receipt.run.control).toBe("");
		expect(verdict.status).toBe("pass");
		expect(verdict.control).toBeUndefined();
		const other = await evaluateReplayStop({ ...input, stop: 1, run: { ...finalRun(), control: "page-repeat" } });
		expect(
			verdictForReceipts({ manifest: input.manifest, receipts: [receipt, other] }).failures.map(
				failure => failure.code,
			),
		).toContain("receipt-run-mismatch");
	});

	it.each([
		["a control switch", { ...finalRun(), control: "range-from-zero" }, "acceptance-control-set"],
		[
			"a dirty Legion tree",
			{ ...finalRun(), trees: { fork: tree("/fork"), legion: tree("/legion", { clean: false }) } },
			"acceptance-tree-unclean",
		],
		[
			"an unrecorded fork commit",
			{ ...finalRun(), trees: { fork: tree("/fork", { commit: null }), legion: tree("/legion") } },
			"acceptance-tree-unclean",
		],
		[
			"a control commit in the fork tree",
			{
				...finalRun(),
				trees: {
					fork: tree("/fork", {
						control: {
							name: "memory-transcript-17195b0b",
							patchSha256: "1".repeat(64),
							base: "0".repeat(40),
							patch: "verified",
						},
					}),
					legion: tree("/legion"),
				},
			},
			"control-commit-unexpected",
		],
	] as const)("refuses an acceptance run with %s", async (_name, run, code) => {
		const input = await fixture();
		input.manifest.purpose = "acceptance";
		delete input.manifest.smokeStage;
		const clean = (await verdictUnder(input, finalRun())).verdict.failures.map(failure => failure.code);
		expect(clean.filter(found => refusals.includes(found))).toEqual([]);
		expect((await verdictUnder(input, run)).verdict.failures.map(failure => failure.code)).toContain(code);
	});

	it("leaves a development subset's control unrefused, as it can never pass", async () => {
		const input = await fixture();
		input.manifest.purpose = "acceptance";
		delete input.manifest.smokeStage;
		const { verdict } = await verdictUnder(input, {
			...finalRun(),
			control: "range-from-zero",
			developmentSubset: [1],
		});
		expect(verdict.failures.map(failure => failure.code)).not.toContain("acceptance-control-set");
		expect(verdict.status).toBe("fail");
	});

	it("counts a control whose declared consequences fire on the predicted code's own call", async () => {
		const verdict = await controlRun([predicted, refused("read:7")], ["read:7"]);
		expect(verdict.failures.map(failure => failure.code)).toEqual([
			"database-part-outside-permission",
			"accounting-read-refused",
			"whole-read-rate",
		]);
		expect(verdict.control).toMatchObject({
			predictedCount: 1,
			consequent: { "accounting-read-refused": 1, "whole-read-rate": 1 },
			other: [],
			counted: true,
		});
	});

	it.each([
		["a declared code on another call", [predicted, refused("read:8")], ["read:7"], "accounting-read-refused"],
		["a whole read on another call", [predicted, refused("read:7")], ["read:8"], "whole-read-rate"],
		[
			"an undeclared code",
			[predicted, { code: "yielded-line-repeated", stop: 1, call: "read:7" }],
			[],
			"yielded-line-repeated",
		],
	] as const)("fails a control run with %s as control-failed-other", async (_name, failures, wholeCalls, other) => {
		const verdict = await controlRun([...failures], [...wholeCalls]);
		expect(verdict.control?.other.map(failure => failure.code)).toContain(other);
		expect(verdict.control?.counted).toBe(false);
		expect(verdict.failures.map(failure => failure.code)).toContain("control-failed-other");
	});

	it("fails a control run with no clean switch-off receipt of its stop", async () => {
		const verdict = await controlRun([predicted], [], { baseline: false });
		expect(verdict.control?.other).toEqual([{ code: "control-baseline-missing", stop: 1 }]);
		expect(verdict.control?.counted).toBe(false);
	});

	it("fails a control run without its predicted code", async () => {
		const verdict = await controlRun([], []);
		expect(verdict.failures.map(failure => failure.code)).toEqual(["control-predicted-code-missing"]);
		expect(verdict.control).toMatchObject({ predictedCount: 0, counted: false });
	});

	it("counts the predicted code on the partial way only", async () => {
		const verdict = await controlRun([predicted, { ...predicted, way: "full" }], ["read:7"]);
		expect(verdict.control).toMatchObject({ predictedCount: 1, counted: false });
		expect(verdict.control?.other).toMatchObject([{ code: "database-part-outside-permission", way: "full" }]);
	});

	it("counts a harness self-check's predicted code on no way, as the comparison names a request mismatch", async () => {
		const verdict = await controlRun([{ code: "provider-request-mismatch", stop: 1 }], [], {
			control: "request-mismatch",
		});
		expect(verdict.control).toMatchObject({ predictedCount: 1, other: [], counted: true });
	});
	it("counts the stream-from-zero control, its unstreamed append naming the refused stream read where no whole read took its place", async () => {
		const input = await fixture();
		input.manifest.stops[0]!.selectionReasons = ["held-position-before-cut"];
		const partial = input.runs[0]!;
		partial.accounting.reads = partial.accounting.reads.map(read => ({ ...read, cause: "position-stream" }));
		const clean = (await verdictUnder(input, finalRun())).receipt;
		const read = partial.events.find(event => event.kind === "storage" && event.readId === 9)!;
		partial.accounting.reads = partial.accounting.reads.map(item => ({
			...item,
			cause: "hindsight-outside-stretch",
			allowed: false,
		}));
		partial.accounting.failures = [
			{
				code: "yielded-range-outside-permission",
				stop: 1,
				way: "partial",
				operation: read.operation,
				eventOrder: read.order,
			},
		];
		const controlled = await evaluateReplayStop({
			...input,
			stop: 1,
			run: { ...finalRun(), control: "hindsight-stream-from-zero" },
		});
		expect(controlled.failures.find(failure => failure.code === "append-stretch-not-streamed")?.call).toBe("read:9");
		const verdict = verdictForReceipts({
			manifest: input.manifest,
			receipts: [controlled],
			baselineReceipts: [clean],
		});
		expect(verdict.control).toMatchObject({
			predictedCount: 1,
			consequent: { "accounting-read-refused": 1, "append-stretch-not-streamed": 1 },
			other: [],
			counted: true,
		});
	});

	it("fails the stream-from-zero control where its fault counts a whole-session read", async () => {
		const input = await fixture();
		input.manifest.stops[0]!.selectionReasons = ["held-position-before-cut"];
		input.runs[0]!.accounting.reads = input.runs[0]!.accounting.reads.map(read => ({
			...read,
			cause: "position-stream",
		}));
		const clean = (await verdictUnder(input, finalRun())).receipt;
		const controlled = await evaluateReplayStop({
			...input,
			stop: 1,
			run: { ...finalRun(), control: "hindsight-stream-from-zero" },
		});
		const yielded = { code: "yielded-range-outside-permission", stop: 1, way: "partial" as const, call: "read:7" };
		const verdict = verdictForReceipts({
			manifest: input.manifest,
			receipts: [reseal(controlled, { failures: [yielded], wholeCalls: ["read:7"], wholeSessionRead: true })],
			baselineReceipts: [clean],
		});
		expect(verdict.control?.other.map(failure => failure.code)).toEqual(["whole-read-rate"]);
		expect(verdict.control?.counted).toBe(false);
	});

	it.each([
		["range-from-zero", "a stop that compares no full way", { comparison: false }],
		["append-stretch-undescribed", "a stop whose held position does not lie before the cut", {}],
	] as const)("fails %s replayed at %s", async (control, _name, change) => {
		const input = await fixture();
		Object.assign(input.manifest.stops[0]!, change);
		if ("comparison" in change) {
			input.manifest.comparisonStops = [];
			input.runs = input.runs.filter(run => run.result.way === "partial");
		}
		const { verdict } = await verdictUnder(input, { ...finalRun(), control });
		expect(verdict.failures).toContainEqual({ code: "control-stop-unsuitable", stop: 1 });
	});

	it("refuses a final run that kept raw error text", async () => {
		const input = await fixture();
		input.manifest.purpose = "acceptance";
		delete input.manifest.smokeStage;
		const codes = async (diagnose: boolean) =>
			(await verdictUnder(input, { ...finalRun(), diagnose })).verdict.failures.map(failure => failure.code);
		expect(await codes(false)).not.toContain("acceptance-diagnose-set");
		expect(await codes(true)).toContain("acceptance-diagnose-set");
	});

	it("works out the ten comparison stops again and fails a manifest whose choice differs", async () => {
		const input = await fixture();
		acceptanceStops(input);
		const codes = async () => (await verdictUnder(input, finalRun())).verdict.failures.map(failure => failure.code);
		expect(await codes()).not.toContain("stop-selection-mismatch");
		const chosen = input.manifest.stops.find(item => item.comparison)!;
		const other = input.manifest.stops.find(item => !item.comparison)!;
		chosen.comparison = false;
		other.comparison = true;
		other.selectionReasons = chosen.selectionReasons;
		chosen.selectionReasons = [];
		input.manifest.comparisonStops = input.manifest.stops.filter(item => item.comparison).map(item => item.k);
		expect(await codes()).toContain("stop-selection-mismatch");
	});

	it.each([
		[
			"a fork tree holding a change",
			{
				...finalRun(),
				control: "range-from-zero",
				trees: { fork: tree("/fork", { clean: false }), legion: tree("/legion") },
			},
			"control-tree-unclean",
		],
		[
			"a control commit that is not its patch on its base",
			{
				...finalRun(),
				control: "legion-phase-stall-removed",
				trees: {
					fork: tree("/fork"),
					legion: tree("/scratch", {
						control: {
							name: "legion-phase-stall-removed",
							patchSha256: "3".repeat(64),
							base: "1".repeat(40),
							patch: "tree-mismatch",
						},
					}),
				},
			},
			"control-patch-unverified",
		],
	] as const)("refuses a control run on %s", async (_name, run, code) => {
		const input = await fixture();
		expect((await verdictUnder(input, finalRun())).verdict.failures.map(failure => failure.code)).not.toContain(code);
		expect((await verdictUnder(input, run)).verdict.failures.map(failure => failure.code)).toContain(code);
	});

	it("matches no switch-off run on trees holding a change, though the control run's trees are the same", async () => {
		const input = await fixture();
		const dirty = { fork: tree("/fork", { clean: false }), legion: tree("/legion") };
		const clean = (await verdictUnder(input, { ...finalRun(), trees: dirty })).receipt;
		const controlled = await evaluateReplayStop({
			...input,
			stop: 1,
			run: { ...finalRun(), control: "range-from-zero", trees: dirty },
		});
		const codes = verdictForReceipts({
			manifest: input.manifest,
			receipts: [reseal(controlled, { failures: [predicted] })],
			baselineReceipts: [clean],
		}).failures.map(failure => failure.code);
		expect(codes).toContain("control-tree-unclean");
		expect(codes).toContain("control-baseline-missing");
	});

	describe("an accounting control at a comparison stop", () => {
		/**
		 * The verdict of a `range-from-zero` run of the fixture's comparison stop: its partial way's read 9 fetched bytes
		 * outside its allowed ranges, so the accounting fails it and counts it as a refused whole read, and the stop's
		 * compaction proof, which checks that accounting, failed by `compaction-accounting-failed` alone; `change` alters
		 * the run before its evaluation and `receipt` its receipt after.
		 */
		async function accountingRun(
			change: (input: ReplayVerdictInput) => void = () => {},
			receipt: Partial<ReplayStopReceipt> = {},
		) {
			const input = await fixture();
			const clean = (await verdictUnder(input, finalRun())).receipt;
			const partial = input.runs[0]!;
			const read = partial.events.find(event => event.kind === "storage" && event.readId === 9)!;
			partial.accounting.failures = [
				{
					code: "database-part-outside-permission",
					stop: 1,
					way: "partial",
					operation: read.operation,
					eventOrder: read.order,
				},
			];
			partial.accounting.reads = partial.accounting.reads.map(item => ({
				...item,
				cause: "database-unpermitted-part",
				whole: true,
				allowed: false,
			}));
			input.compactions = [
				{
					...input.compactions[0]!,
					failures: [
						{ code: "compaction-accounting-failed", stop: 1, way: "partial", operation: 70, eventOrder: 900 },
					],
				},
			];
			change(input);
			const controlled = await evaluateReplayStop({
				...input,
				stop: 1,
				run: { ...finalRun(), control: "range-from-zero" },
			});
			return verdictForReceipts({
				manifest: input.manifest,
				receipts: [reseal(controlled, receipt)],
				baselineReceipts: [clean],
			});
		}

		it("counts the unverified compaction its accounting failure gives, with every comparison still passing", async () => {
			const verdict = await accountingRun();
			expect(verdict.failures.map(failure => failure.code).sort()).toEqual([
				"accounting-read-refused",
				"compaction-accounting-failed",
				"database-part-outside-permission",
				"receipt-comparison-incomplete",
				"whole-read-rate",
			]);
			expect(verdict.control).toMatchObject({
				predictedCount: 1,
				consequent: {
					"accounting-read-refused": 1,
					"compaction-accounting-failed": 1,
					"receipt-comparison-incomplete": 1,
					"whole-read-rate": 1,
				},
				other: [],
				counted: true,
			});
		});

		it.each([
			[
				"compaction-accounting-failed",
				"the accounting also holds a failure off the predicted call",
				(input: ReplayVerdictInput) => {
					const request = input.runs[0]!.events.find(event => event.kind === "request")!;
					input.runs[0]!.accounting.failures.push({
						code: "yielded-line-repeated",
						stop: 1,
						way: "partial",
						eventOrder: request.order,
					});
				},
			],
			[
				"compaction-accounting-failed",
				"the accounting is another stop's",
				(input: ReplayVerdictInput) => {
					input.runs[0]!.accounting.stop = 2;
				},
			],
			[
				"compaction-accounting-failed",
				"the compaction's accounting failure is the full way's",
				(input: ReplayVerdictInput) => {
					input.compactions[0]!.failures = [{ code: "compaction-accounting-failed", stop: 1, way: "full" }];
				},
			],
			[
				"receipt-comparison-incomplete",
				"the compaction also wrote another entry than the full way's",
				(input: ReplayVerdictInput) => {
					input.compactions[0]!.failures.push({
						code: "compaction-entry-bytes-mismatch",
						stop: 1,
						way: "partial",
						path: "/summary",
					});
				},
			],
			[
				"receipt-comparison-incomplete",
				"the stop's proof is missing",
				(input: ReplayVerdictInput) => {
					input.compactions[0]!.entryFile = null;
				},
			],
		] as const)("leaves %s uncounted where %s", async (code, _name, change) => {
			const verdict = await accountingRun(change);
			expect(verdict.control?.other.map(failure => failure.code)).toContain(code);
			expect(verdict.control?.counted).toBe(false);
		});

		it("leaves the control uncounted where the requests differ between the ways", async () => {
			const verdict = await accountingRun(undefined, {
				failures: [
					{
						code: "database-part-outside-permission",
						stop: 1,
						way: "partial",
						call: "read:9",
					},
					{ code: "provider-request-mismatch", stop: 1, way: "partial" },
				],
			});
			expect(verdict.control?.other.map(failure => failure.code)).toEqual(["provider-request-mismatch"]);
			expect(verdict.control?.counted).toBe(false);
		});
	});

	describe("the generated five-day session's receipt", () => {
		/** The generated-receipt codes of a final run of the fixture's stop, given the receipt `generated` makes. */
		async function generatedCodes(generated?: (manifest: ReplayManifest) => ReplayGeneratedSizeReceipt) {
			const input = await fixture();
			input.manifest.purpose = "acceptance";
			delete input.manifest.smokeStage;
			const receipt = await evaluateReplayStop({ ...input, stop: 1, run: finalRun() });
			return verdictForReceipts({
				manifest: input.manifest,
				receipts: [receipt],
				generatedReceipt: generated?.(input.manifest),
			})
				.failures.map(failure => failure.code)
				.filter(code => code.startsWith("generated-"));
		}

		it("accepts the receipt of the run's trees, every record held under the head's reducers", async () => {
			expect(await generatedCodes(manifest => generatedReceipt(manifest, finalRun(), []))).toEqual([]);
		});

		it.each([
			["missing", undefined, "generated-receipt-missing"],
			[
				"changed after it was sealed",
				(manifest: ReplayManifest) => ({ ...generatedReceipt(manifest, finalRun(), []), held: 29 }),
				"generated-receipt-binding-invalid",
			],
			[
				"of another Legion tree",
				(manifest: ReplayManifest) =>
					generatedReceipt(
						manifest,
						{ ...finalRun(), trees: { fork: tree("/fork"), legion: tree("/other") } },
						[],
					),
				"generated-receipt-run-mismatch",
			],
			[
				"of other plugin entries",
				(manifest: ReplayManifest) =>
					generatedReceipt(manifest, finalRun(), [], { pluginEntries: ["/other/extensions/envoy.ts"] }),
				"generated-receipt-run-mismatch",
			],
			[
				"holding 29 of its 30 records",
				(manifest: ReplayManifest) => generatedReceipt(manifest, finalRun(), [], { held: 29 }),
				"generated-records-failed",
			],
			[
				"with a record one byte past the writer's cap",
				(manifest: ReplayManifest) =>
					generatedReceipt(manifest, finalRun(), [], {
						recordBytes: [...Array.from({ length: 29 }, () => 200_000), 262_145],
					}),
				"generated-records-failed",
			],
			[
				"of four days",
				(manifest: ReplayManifest) =>
					generatedReceipt(manifest, finalRun(), [], {
						hours: 96,
						compactions: 24,
						held: 24,
						recordBytes: Array.from({ length: 24 }, () => 200_000),
					}),
				"generated-records-failed",
			],
			[
				"with a reducer removed",
				(manifest: ReplayManifest) => generatedReceipt(manifest, finalRun(), ["pi-legion.trial-journal"]),
				"generated-declarations-mismatch",
			],
			[
				"under other carry rules",
				(manifest: ReplayManifest) =>
					generatedReceipt(manifest, finalRun(), [], {
						declarations: { ids: [], removed: [], plugins: "4".repeat(64), rules: "other" },
					}),
				"generated-declarations-mismatch",
			],
		] as const)("fails a final run with a generated receipt %s", async (_name, generated, code) => {
			expect(await generatedCodes(generated)).toEqual([code]);
		});
	});

	describe("a consequent code on another call of the prefetch control", () => {
		const prefetched = {
			code: "database-read-join-missing",
			stop: 1,
			way: "partial" as const,
			call: "statement:1.4",
		};
		const unreconciled = {
			code: "database-yielded-reconciliation",
			stop: 1,
			way: "partial" as const,
			call: "read:3",
		};
		/** The prefetch statement's parts, and the walk call yielding `yielded` after `statements` statements of its own. */
		const calls = (yielded: { start: number; bytes: number }, statements = 0): ReplayCallEvidence[] => [
			{
				way: "partial",
				call: "statement:1.4",
				yielded: [],
				statements: 1,
				parts: [
					{ partStart: 0, partStoredBytes: 600, range: { start: 0, bytes: 600 } },
					{ partStart: 600, partStoredBytes: 400, range: { start: 600, bytes: 400 } },
				],
			},
			{ way: "partial", call: "read:3", yielded: [yielded], statements, parts: [] },
		];
		it.each([
			["counts it where the call yielded only bytes of the statement's parts", { start: 550, bytes: 450 }, 0, true],
			["fails it where the call yielded one byte outside those parts", { start: 550, bytes: 451 }, 0, false],
			["fails it where the call issued a statement of its own", { start: 550, bytes: 450 }, 1, false],
		] as const)("%s", async (_name, yielded, statements, counted) => {
			const verdict = await controlRun([prefetched, unreconciled], [], {
				control: "prefetch-session-parts",
				calls: calls(yielded, statements),
			});
			expect(verdict.control?.counted).toBe(counted);
			expect(verdict.control?.other.map(failure => failure.code)).toEqual(
				counted ? [] : ["database-yielded-reconciliation"],
			);
		});
	});

	describe("a scratch-copy control's fence load", () => {
		const base = "1".repeat(40);
		const scratchRun = (name: string): ReplayRunIdentity => ({
			...finalRun(),
			control: name,
			trees: {
				fork: tree("/fork"),
				legion: tree("/scratch", {
					commit: "2".repeat(40),
					control: { name, patchSha256: "3".repeat(64), base, patch: "verified" },
				}),
			},
		});
		const originalRun: ReplayRunIdentity = {
			...finalRun(),
			trees: { fork: tree("/fork"), legion: tree("/legion", { commit: base }) },
		};
		/** The open settles at 900 and the first request goes at 1500; the load began at 869, at the open. */
		const fenced: NonNullable<ReplayStopReceipt["append"]> = {
			streamed: false,
			began: 2068,
			reads: [],
			loads: [{ call: "read:-869", began: 869, reducer: "pi-legion.phase-stall" }],
			openEnd: 900,
			firstRequest: 1500,
		};
		interface FenceRun {
			control?: "legion-phase-stall-removed";
			append?: ReplayStopReceipt["append"];
			wholeCalls?: string[];
			streamed?: boolean;
			baselineRun?: ReplayRunIdentity;
			baselineWhole?: boolean;
			generated?: boolean;
		}
		/**
		 * The verdict of `control`'s stop whose partial way's append and loads are `append`, its counted whole reads
		 * `wholeCalls`, beside the switch-off receipt of `baselineRun` whose append `streamed` its position and which read
		 * the session whole where `baselineWhole`, and the generated session's receipt of the run unless not `generated`.
		 */
		async function fenceRun({
			control = "legion-phase-stall-removed",
			append = fenced,
			wholeCalls = ["read:-869", "read:6"],
			streamed = true,
			baselineRun = originalRun,
			baselineWhole = false,
			generated = true,
		}: FenceRun = {}) {
			const input = await fixture();
			const run = scratchRun(control);
			const clean = (await verdictUnder(input, baselineRun)).receipt;
			const controlled = await evaluateReplayStop({ ...input, stop: 1, run });
			const unstreamed = { code: "append-stretch-not-streamed", stop: 1, way: "partial" as const };
			return verdictForReceipts({
				manifest: input.manifest,
				receipts: [reseal(controlled, { failures: [unstreamed], wholeCalls, wholeSessionRead: true, append })],
				baselineReceipts: [
					reseal(clean, {
						append: { ...fenced, loads: [], reads: [400], streamed },
						wholeSessionRead: baselineWhole,
					}),
				],
				generatedReceipt: generated
					? generatedReceipt(input.manifest, run, [REPLAY_CONTROLS[control].reducer])
					: undefined,
			});
		}

		it("counts it where the reducer's typed error loaded the history at the open, before the append, and the switch-off run streamed", async () => {
			const verdict = await fenceRun();
			expect(verdict.failures.map(failure => failure.code)).toEqual([
				"append-stretch-not-streamed",
				"whole-read-rate",
			]);
			expect(verdict.control).toMatchObject({
				predictedCount: 1,
				consequent: { "append-stretch-not-streamed": 1 },
				other: [],
				counted: true,
			});
		});

		it.each([
			["the load began after the append", { append: { ...fenced, began: 800 } }],
			["the append read storage after the load began", { append: { ...fenced, reads: [900] } }],
			["the switch-off run did not stream its append", { streamed: false }],
		] satisfies [string, FenceRun][])(
			"fails the unstreamed append as control-failed-other where %s",
			async (_name, change) => {
				const verdict = await fenceRun(change);
				expect(verdict.control?.other.map(failure => failure.code)).toEqual(["append-stretch-not-streamed"]);
				expect(verdict.failures.map(failure => failure.code)).toContain("control-failed-other");
			},
		);

		it.each([
			[
				"another reducer's typed error caused the load",
				{ append: { ...fenced, loads: [{ ...fenced.loads[0]!, reducer: "pi-envoy.card-times" }] } },
			],
			["the whole-read rate does not count the load", { wholeCalls: ["read:6"] }],
			["the load began after the open settled", { append: { ...fenced, openEnd: 800 } }],
			["the switch-off run read the session whole", { baselineWhole: true }],
		] satisfies [string, FenceRun][])("misses the predicted whole-read rate where %s", async (_name, change) => {
			const verdict = await fenceRun(change);
			expect(verdict.control?.predictedCount).toBe(0);
			expect(verdict.control?.other.map(failure => failure.code)).toContain("whole-read-rate");
			expect(verdict.failures.map(failure => failure.code)).toContain("control-predicted-code-missing");
		});

		describe("the trial-journal control's unanswered throw", () => {
			const READER = "pi-legion.trial-journal";
			/** The partial way's unanswered throw of `reducer`'s typed error, on the call of operation 7. */
			const thrown = (reducer: string): ReplayFailure => ({
				code: "throw-unanswered",
				stop: 1,
				way: "partial",
				operation: 7,
				eventOrder: 7,
				digest: sha256(reducer),
			});
			/** The partial way's `reader-missing` of `reader`, on the operation of its first call where one began. */
			const missing = (reader: string, operation?: number): ReplayFailure => ({
				code: "reader-missing",
				stop: 1,
				way: "partial",
				operation,
				digest: sha256(reader),
			});
			/** The comparison's parity failure for the full way's trial-journal call, second among its readers, taken out. */
			const unpaired: ReplayFailure = {
				code: "reader-parity-mismatch",
				stop: 1,
				pair: { partial: null, full: { index: 1, reader: READER, phase: "turn" } },
			};
			/** The verdict of the control's stop whose failures are `failures`, beside a clean switch-off run's receipt. */
			async function trialRun(failures: ReplayFailure[]) {
				const input = await fixture();
				const run = scratchRun("legion-trial-journal-removed");
				const clean = (await verdictUnder(input, originalRun)).receipt;
				const controlled = await evaluateReplayStop({ ...input, stop: 1, run });
				return verdictForReceipts({
					manifest: input.manifest,
					receipts: [reseal(controlled, { failures })],
					baselineReceipts: [clean],
					generatedReceipt: generatedReceipt(input.manifest, run, [READER]),
				});
			}

			it("counts the trial-journal read's unanswered throw, its missing reader and the comparison's pairing", async () => {
				const verdict = await trialRun([thrown(READER), missing(READER, 7), unpaired]);
				expect(verdict.control).toMatchObject({
					predictedCount: 1,
					consequent: { "reader-missing": 1, "reader-parity-mismatch": 1 },
					other: [],
					counted: true,
				});
			});

			it("misses the predicted throw where another reducer's read threw it", async () => {
				const verdict = await trialRun([thrown("pi-envoy.card-times"), missing(READER, 7)]);
				expect(verdict.control?.predictedCount).toBe(0);
				expect(verdict.control?.other.map(failure => failure.code)).toEqual([
					"throw-unanswered",
					"reader-missing",
					"control-predicted-code-missing",
				]);
				expect(verdict.failures.map(failure => failure.code)).toContain("control-predicted-code-missing");
			});

			it.each([
				["another reader is missing", [thrown(READER), missing("pi-legion.phase-stall", 7)], "reader-missing"],
				[
					"the first request never read the trial journal, and a trial-journal throw sits on another call",
					[thrown(READER), missing(READER)],
					"reader-missing",
				],
				[
					"the comparison pairs one reader fewer where the trial-journal reader answered",
					[thrown(READER), unpaired],
					"reader-parity-mismatch",
				],
				[
					"the readers still differ in number once the comparison took the trial-journal call out",
					[thrown(READER), missing(READER, 7), unpaired, { code: "reader-parity-mismatch", stop: 1 }],
					"reader-parity-mismatch",
				],
				[
					"a pair the comparison made again without the trial-journal call differs",
					[
						thrown(READER),
						missing(READER, 7),
						unpaired,
						{
							code: "reader-answer-mismatch",
							stop: 1,
							pair: {
								partial: { index: 1, reader: "pi-envoy.card-times", phase: "turn" },
								full: { index: 2, reader: "pi-envoy.card-times", phase: "turn" },
							},
						},
					],
					"reader-answer-mismatch",
				],
			] satisfies [string, ReplayFailure[], string][])(
				"fails it as control-failed-other where %s",
				async (_name, failures, other) => {
					const verdict = await trialRun(failures);
					expect(verdict.control?.other.map(failure => failure.code)).toEqual([other]);
					expect(verdict.failures.map(failure => failure.code)).toContain("control-failed-other");
				},
			);

			/** A change of the control's stop's events, made before its comparison. */
			type TrialChange = (input: ReplayVerdictInput) => void | Promise<void>;
			/**
			 * `events` with a call of `reader` in the phase of the first trial-journal answer, just after it, answered by
			 * `answerFile` on `operation` (else the trial-journal call's), and each event's order its place.
			 */
			function afterTrialJournal(
				events: readonly ReplayEvent[],
				reader: string,
				answerFile: string,
				operation?: number,
			): ReplayEvent[] {
				const at = events.findIndex(
					event => event.kind === "reader" && event.reader === READER && event.point === "end",
				);
				const read = events[at]!;
				const call = {
					process: read.process,
					stop: read.stop,
					way: read.way,
					phase: read.phase,
					operation: operation ?? read.operation,
					elapsedMs: read.elapsedMs,
					rssBytes: read.rssBytes,
					order: read.order,
					kind: "reader" as const,
					reader,
				};
				return events
					.toSpliced(at + 1, 0, { ...call, point: "begin" }, { ...call, point: "end", answerFile })
					.map((event, position) => ({ ...event, order: position + 1 }));
			}
			/** Has the partial way's one answer of `reader` hold `text`. */
			async function answerOnPartial(input: ReplayVerdictInput, reader: string, text: string): Promise<void> {
				const answerFile = path.join(input.manifest.runDir, `partial-${reader}`);
				await Bun.write(answerFile, text);
				replaceEvent(
					input,
					event => event.kind === "reader" && event.reader === reader && event.point === "end",
					event => (event.kind === "reader" ? { ...event, answerFile } : event),
				);
			}
			/**
			 * The verdict of the control's stop through the comparison, beside the stop's clean switch-off receipt: both
			 * ways read their card times at the turn after their trial journal, and the partial way's trial-journal read
			 * throws the reducer's typed error. `both` changes both ways before the clean receipt is taken; `partial`
			 * changes the partial way after its read threw.
			 */
			async function comparedTrialRun({ both, partial }: { both?: TrialChange; partial?: TrialChange } = {}) {
				const input = await fixture();
				const cards = path.join(input.manifest.runDir, "card-times-answer");
				await Bun.write(cards, '{"cards":[]}');
				for (const way of input.runs) way.events = afterTrialJournal(way.events, "pi-envoy.card-times", cards);
				await both?.(input);
				const clean = (await verdictUnder(input, originalRun)).receipt;
				throwTrialJournal(input);
				await partial?.(input);
				const run = scratchRun("legion-trial-journal-removed");
				const controlled = await evaluateReplayStop({ ...input, stop: 1, run });
				return verdictForReceipts({
					manifest: input.manifest,
					receipts: [controlled],
					baselineReceipts: [clean],
					generatedReceipt: generatedReceipt(input.manifest, run, [READER]),
				});
			}

			it("counts the comparison's failures of the pairs the missing trial-journal read shifted", async () => {
				const verdict = await comparedTrialRun();
				expect(verdict.control).toMatchObject({
					predictedCount: 1,
					consequent: { "reader-missing": 1, "reader-parity-mismatch": 2, "reader-answer-mismatch": 1 },
					other: [],
					counted: true,
				});
			});

			it("fails a phase-stall answer change at the open as control-failed-other, though the stop misses the trial-journal read", async () => {
				const verdict = await comparedTrialRun({
					partial: input => answerOnPartial(input, "pi-legion.phase-stall", '{"phase":"stalled"}'),
				});
				const phaseStall = { index: 0, reader: "pi-legion.phase-stall", phase: "open" };
				expect(verdict.control?.other).toEqual([
					expect.objectContaining({
						code: "reader-answer-mismatch",
						pair: { partial: phaseStall, full: phaseStall },
					}),
				]);
				expect(verdict.control?.counted).toBe(false);
				expect(verdict.failures.map(failure => failure.code)).toContain("control-failed-other");
			});

			it("fails a changed card-times answer the comparison pairs again without the trial-journal call as control-failed-other", async () => {
				const verdict = await comparedTrialRun({
					partial: input => answerOnPartial(input, "pi-envoy.card-times", '{"cards":null}'),
				});
				expect(verdict.control?.other).toEqual([
					expect.objectContaining({
						code: "reader-answer-mismatch",
						pair: {
							partial: { index: 1, reader: "pi-envoy.card-times", phase: "turn" },
							full: { index: 2, reader: "pi-envoy.card-times", phase: "turn" },
						},
					}),
				]);
				expect(verdict.control?.counted).toBe(false);
				expect(verdict.failures.map(failure => failure.code)).toContain("control-failed-other");
			});

			it("fails the kept reader count where the partial way also left another reader's call unanswered", async () => {
				const verdict = await comparedTrialRun({
					partial: input => {
						input.runs[0]!.events = input.runs[0]!.events.filter(
							event =>
								!(event.kind === "reader" && event.reader === "pi-envoy.card-times" && event.point === "end"),
						);
					},
				});
				expect(verdict.control?.other).toEqual([{ code: "reader-parity-mismatch", stop: 1 }]);
				expect(verdict.control?.counted).toBe(false);
			});

			it("takes out the full way's trial-journal call of the same rank in its phase as the partial way's unanswered one", async () => {
				const call = (index: number) => ({ index, reader: READER, phase: "turn" });
				const verdict = await comparedTrialRun({
					both: async input => {
						const answerFile = path.join(input.manifest.runDir, "trial-journal-second");
						await Bun.write(answerFile, "true");
						for (const way of input.runs) way.events = afterTrialJournal(way.events, READER, answerFile, 2);
					},
					// The partial way's second answer equals the full way's first, so pairing it with the full way's first
					// call instead of its second would hide that it differs from the second.
					partial: input => answerOnPartial(input, READER, "false"),
				});
				expect(verdict.control?.other).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ code: "reader-parity-mismatch", pair: { partial: null, full: call(1) } }),
						expect.objectContaining({
							code: "reader-answer-mismatch",
							pair: { partial: call(1), full: call(2) },
						}),
					]),
				);
			});

			it("leaves the control uncounted where one stop it replayed shows no unanswered throw", async () => {
				const input = await fixture();
				acceptanceStops(input);
				const [first, second] = input.manifest.comparisonStops as [number, number];
				const run = { ...scratchRun("legion-trial-journal-removed"), developmentSubset: [first, second] };
				const controlled = await evaluateReplayStop({ ...input, stop: 1, run });
				const clean = await evaluateReplayStop({ ...input, stop: 1, run: originalRun });
				const shown = (k: number) => [thrown(READER), missing(READER, 7)].map(failure => ({ ...failure, stop: k }));
				const verdict = (failures: ReplayFailure[]) =>
					verdictForReceipts({
						manifest: input.manifest,
						receipts: [
							reseal(controlled, {
								stop: first,
								failures: shown(first),
								compared: true,
								compactionVerified: true,
							}),
							reseal(controlled, {
								stop: second,
								failures,
								compared: true,
								compactionVerified: true,
								partialProcess: 3,
								fullProcess: 4,
							}),
						],
						baselineReceipts: [first, second].map(k => reseal(clean, { stop: k, failures: [] })),
						generatedReceipt: generatedReceipt(input.manifest, run, [READER]),
					});
				const both = verdict(shown(second));
				expect(both.failures.map(failure => failure.code)).toEqual([
					"throw-unanswered",
					"reader-missing",
					"throw-unanswered",
					"reader-missing",
				]);
				expect(both.control?.counted).toBe(true);
				const one = verdict([]);
				expect(one.control?.other).toEqual([{ code: "control-predicted-code-missing", stop: second }]);
				expect(one.control?.counted).toBe(false);
				expect(one.failures.map(failure => failure.code)).toContain("control-failed-other");
			});
		});

		it("fails a run without the generated session's receipt of its trees", async () => {
			const verdict = await fenceRun({ generated: false });
			expect(verdict.control?.other.map(failure => failure.code)).toEqual(["generated-receipt-missing"]);
			expect(verdict.control?.counted).toBe(false);
		});

		it.each([
			["ran the control commit", { ...scratchRun("legion-phase-stall-removed"), control: "" }],
			[
				"ran another commit than the control commit's base",
				{ ...originalRun, trees: { ...originalRun.trees, legion: tree("/legion", { commit: "4".repeat(40) }) } },
			],
			[
				"ran another fork tree",
				{ ...originalRun, trees: { ...originalRun.trees, fork: tree("/fork", { commit: "5".repeat(40) }) } },
			],
			[
				"ran a fork tree holding a change",
				{ ...originalRun, trees: { ...originalRun.trees, fork: tree("/fork", { clean: false }) } },
			],
		] as const)("misses the switch-off run that %s", async (_name, baselineRun) => {
			const verdict = await fenceRun({ baselineRun });
			expect(verdict.failures.map(failure => failure.code)).toContain("control-baseline-missing");
			expect(verdict.control?.counted).toBe(false);
		});
	});

	describe("the proof control's unverified compaction", () => {
		const pointer = (item: string) => `/reducers/states/core.memory-transcript/items/sha256:${sha256(item)}/proof`;
		const mismatch = (way: "partial" | "full", item: string): ReplayFailure => ({
			code: "compaction-proof-recompute-mismatch",
			stop: 1,
			way,
			path: pointer(item),
			digest: sha256(`${way}:${item}`),
		});
		/**
		 * The verdict of a `proof-stored-byte` run whose stop's proof gives `failures` on a record with two items that
		 * hold a proof and one that does not, its proof changed by `proof` and its receipt by `receipt`.
		 */
		async function proofRun(
			failures: ReplayFailure[],
			{
				proof = {},
				receipt = {},
			}: { proof?: Partial<ReplayCompactionProof>; receipt?: Partial<ReplayStopReceipt> } = {},
		) {
			const input = await fixture();
			const clean = (await verdictUnder(input, finalRun())).receipt;
			const items = { a: { line: { start: 10 }, proof: 1 }, b: { line: { start: 20 }, proof: 2 }, c: {} };
			const record = JSON.stringify({
				reducers: { states: { "core.memory-transcript": encodeReducerState({ items }) } },
			});
			const recordFile = path.join(input.manifest.runDir, "proof-record.json");
			await Bun.write(recordFile, record);
			input.compactions = [
				{ ...input.compactions[0]!, failures, recordFile, recordDigest: sha256(record), ...proof },
			];
			const controlled = await evaluateReplayStop({
				...input,
				stop: 1,
				run: { ...finalRun(), control: "proof-stored-byte" },
			});
			return verdictForReceipts({
				manifest: input.manifest,
				receipts: [reseal(controlled, receipt)],
				baselineReceipts: [clean],
			});
		}

		it("counts it where the proof failed by the predicted code alone, once for each proved item on the partial way", async () => {
			const verdict = await proofRun([mismatch("partial", "a"), mismatch("partial", "b")]);
			expect(verdict.failures.map(failure => failure.code)).toEqual([
				"receipt-comparison-incomplete",
				"compaction-proof-recompute-mismatch",
				"compaction-proof-recompute-mismatch",
			]);
			expect(verdict.control).toMatchObject({
				predictedCount: 2,
				consequent: { "receipt-comparison-incomplete": 1 },
				other: [],
				counted: true,
			});
		});

		it.each([
			["the proof also failed on the full way", [mismatch("full", "a")], {}, {}],
			["the receipt's compared flag disagrees with the comparison list", [], {}, { compared: false }],
			["the stop's proof is missing", [], { entryFile: null }, {}],
		] as const)("fails it as control-failed-other where %s", async (_name, extra, proof, receipt) => {
			const verdict = await proofRun([mismatch("partial", "a"), mismatch("partial", "b"), ...extra], {
				proof,
				receipt,
			});
			expect(verdict.control?.other.map(failure => failure.code)).toContain("receipt-comparison-incomplete");
			expect(verdict.control?.counted).toBe(false);
			expect(verdict.failures.map(failure => failure.code)).toContain("control-failed-other");
		});
	});

	it("names each refused read's call in its failure and each counted whole read's call in the receipt", async () => {
		const input = await fixture();
		input.runs[0]!.accounting.reads.push({
			operation: 1,
			readId: 90,
			cause: "database-unpermitted-part",
			whole: true,
			allowed: false,
			bytes: 100,
			fetches: 1,
			ranges: [],
		});
		const { receipt } = await verdictUnder(input, finalRun());
		expect(receipt.failures.filter(failure => failure.code === "accounting-read-refused")).toMatchObject([
			{ call: "read:90" },
		]);
		expect(receipt.wholeCalls).toEqual(["read:90"]);
	});

	it("requires a scratch-copy control's commit in the tree it changes", async () => {
		const input = await fixture();
		const run: ReplayRunIdentity = { ...finalRun(), control: "legion-phase-stall-removed" };
		expect((await verdictUnder(input, run)).verdict.failures.map(failure => failure.code)).toContain(
			"control-commit-missing",
		);
		const planted = {
			...run,
			trees: {
				fork: tree("/fork"),
				legion: tree("/scratch", {
					control: {
						name: "legion-phase-stall-removed",
						patchSha256: "2".repeat(64),
						base: "0".repeat(40),
						patch: "verified",
					},
				}),
			},
		};
		expect((await verdictUnder(input, planted)).verdict.failures.map(failure => failure.code)).not.toContain(
			"control-commit-missing",
		);
	});

	it("misses no receipt of a stop a control run's subset left out", async () => {
		const input = await fixture();
		input.manifest.stops.push({ ...stop(2), comparison: false });
		input.runs[0]!.accounting.failures = [{ code: "database-part-outside-permission", stop: 1 }];
		const control = { ...finalRun(), control: "range-from-zero" };
		const missing = async (run: ReplayRunIdentity) =>
			(await verdictUnder(input, run)).verdict.failures.filter(failure => failure.code === "stop-receipt-missing");
		expect(await missing({ ...control, developmentSubset: [1] })).toEqual([]);
		expect(await missing(control)).toEqual([{ code: "stop-receipt-missing", stop: 2 }]);
	});
});
