import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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
	ReplayEvent,
	ReplayManifest,
	ReplayProcessResult,
	ReplayStop,
	StorageEvent,
	WriteEvent,
} from "./contracts";
import { attributeThrows } from "./fences";
import { replayDiscoveryOverlay } from "./discovery-overlay";
import { replayModelKey } from "./network-guard";
import {
	evaluateReplayStop,
	reportForReceipts,
	reportForReplay,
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
		answersLine: null,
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
		stops: [stop(1)],
		comparisonStops: [1],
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
	for (const reader of ["pi-legion.phase-stall", "pi-envoy.answers", "pi-envoy.answers-takes"]) {
		const phase = reader === "pi-legion.phase-stall" ? ("open" as const) : ("turn" as const);
		events.push({ ...base(), phase, kind: "reader", reader, point: "begin" });
		events.push({ ...base(), phase, kind: "reader", reader, point: "end" });
	}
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
		await Bun.write(
			answerFile,
			event.reader === "pi-legion.phase-stall"
				? '{"phase":"ready"}'
				: event.reader === "pi-envoy.answers"
					? '{"answers":[]}'
					: '{"taken":[]}',
		);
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
	it("accepts a completed partial RPC turn with a received retain and passive idle", async () =>
		expect((await verdictForReplay(await fixture())).status).toBe("pass"));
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
	it.each(["pi-legion.phase-stall", "pi-envoy.answers", "pi-envoy.answers-takes", "pi-envoy.card-times"])(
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
	});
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
	it("reports whether each way's append streamed its position, with its reads and bytes in all and by cause", async () => {
		const input = await fixture();
		const partial = input.runs[0]!;
		partial.accounting.reads = partial.accounting.reads.map(read => ({ ...read, cause: "position-stream" }));
		const full = input.runs[1]!;
		full.accounting.reads = partial.accounting.reads.map(read => ({ ...read, cause: "document-claims" }));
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
			},
		]);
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
					event.kind === "reader" && event.reader === "pi-envoy.answers" && event.point === "end"
						? { ...event, answerFile: changed }
						: event,
				);
			if (control === "reader-parity")
				full.events = full.events.filter(
					event => event.kind !== "reader" || event.reader !== "pi-envoy.answers-takes",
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
