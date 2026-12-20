import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../../../src/config/settings";
import { resolveModelCompactionSettings } from "../../../src/session/model-compaction-threshold";
import { IdSetWriter } from "../../../src/session/resume-record";
import { RESUME_RECORD_VERSION, type CompactionEntry, type ResumeRecord } from "../../../src/session/session-entries";
import {
	addStoredLineTerm,
	hashedStoredLine,
	storedLineHash,
	storedLineTerm,
} from "../../../src/session/session-entry-ranges";
import { encodeReducerState } from "../../../src/session/session-reducers";
import {
	compactionPlan,
	replayIdCandidateAllowed,
	verifyCompaction,
	type ReplayCompactionVerification,
} from "./compaction";
import type {
	CompactionEvent,
	ReplayAccounting,
	ReplayEvent,
	ReplayEventBase,
	ReplayStop,
	ReplayWay,
} from "./contracts";
import { REPLAY_MODEL_BASE_URL } from "./network-guard";

const RUN = "/replay-compaction-test";
const AT = 1_800_000_000_000;
const SETTINGS_FILE = `${RUN}/recorded-settings.json`;

interface Fixture extends Omit<ReplayCompactionVerification, "partial" | "full"> {
	partial: { events: ReplayEvent[]; snapshots: Map<string, Uint8Array>; storedFile: string };
	full: { events: ReplayEvent[]; snapshots: Map<string, Uint8Array>; storedFile: string };
}

function recordedModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing synthetic fixture model");
	return { ...model, contextWindow: 100_000 };
}

function recordedSettings(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"compaction.enabled": true,
		"compaction.methodOrder": ["soft"],
		"compaction.thresholdTokens": 50_000,
		"compaction.modelThresholdsEnabled": false,
		...overrides,
	});
}

function record(): ResumeRecord {
	const ids = new IdSetWriter();
	ids.add("before01");
	return {
		version: RESUME_RECORD_VERSION,
		sessionId: "synthetic-session",
		rules: "synthetic-carry-rules",
		storeMaskRules: "off",
		builtAt: AT,
		entryCount: 1,
		cutEntryId: "cut00001",
		ids: ids.finish(),
		carried: [
			{
				entry: {
					type: "custom",
					id: "before01",
					parentId: null,
					timestamp: new Date(AT - 1000).toISOString(),
					customType: "synthetic-kept",
					data: { count: 7 },
				},
				onPath: true,
			},
		],
		reducers: { digest: "synthetic-reducers", states: { "test.reducer": encodeReducerState({ count: 7 }) } },
	};
}

function base(way: ReplayWay, order: number, operation = 10): ReplayEventBase {
	return {
		process: way === "partial" ? 1 : 2,
		stop: 1,
		way,
		order,
		operation,
		phase: "compaction",
		elapsedMs: order,
		rssBytes: 1024,
	};
}

function stop(): ReplayStop {
	return {
		k: 1,
		compactionId: "previous",
		entryIndex: 3,
		end: 2000,
		cut: { id: "cut00001", index: 1, digest: "0".repeat(64), start: 1000, bytes: 200 },
		compaction: { id: "previous", index: 3, digest: "1".repeat(64), start: 1800, bytes: 200 },
		at: AT - 60_000,
		resumeAt: AT,
		cooldownMovedFrom: null,
		eligible: true,
		exclusion: null,
		walk: [{ start: 1000, bytes: 1000 }],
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
		selectionReasons: ["newest"],
		model: recordedModel(),
		modelSource: {
			entryId: "assistant",
			index: 1,
			selector: `${recordedModel().provider}/${recordedModel().id}`,
			descriptorSha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(recordedModel())).digest("hex"),
		},
		role: { role: "synthetic-role", issue: null, tree: null, project: "legion", controller: false },
		recordBytes: 100,
		idSetBytes: 100,
		cardTimesBytes: 0,
	};
}

function fixture(): Fixture {
	const settings = recordedSettings();
	const model = { ...recordedModel(), baseUrl: REPLAY_MODEL_BASE_URL };
	const plan = compactionPlan({ model, settings, settingsFile: SETTINGS_FILE, method: "soft" });
	const makeRun = (way: ReplayWay) => {
		const prefix = `${RUN}/${way}`;
		const built = record();
		const entry: CompactionEntry = {
			type: "compaction",
			id: "new00001",
			parentId: "reply001",
			timestamp: new Date(AT).toISOString(),
			firstKeptEntryId: "cut00001",
			summary: "synthetic summary",
			tokensBefore: 58_194,
			method: "soft",
			resume: built,
		};
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "synthetic response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			timestamp: AT,
			usage: {
				...plan.usage,
				totalTokens: 58_194,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const snapshots = new Map<string, Uint8Array>();
		const save = (name: string, value: unknown) => {
			const file = `${prefix}/${name}.json`;
			snapshots.set(file, new TextEncoder().encode(JSON.stringify(value)));
			return file;
		};
		const modelFile = save("model", { ...model, compatConfig: model.compat, promptCacheConfig: model.promptCache });
		const settingsFile = save("settings", resolveModelCompactionSettings(settings, model));
		const entryFile = save("entry", entry);
		const recordFile = save("record", built);
		const fullFoldRecordFile = `${RUN}/full/record.json`;
		const assistantFile = save("assistant", {
			type: "message",
			id: "reply001",
			parentId: "user0001",
			timestamp: new Date(AT).toISOString(),
			message,
		});
		const events: ReplayEvent[] = [
			{
				...base(way, 0, 0),
				phase: "open",
				kind: "open",
				path: way,
				recordId: way === "partial" ? "previous" : null,
				cutId: way === "partial" ? "cut00001" : null,
				cause: way === "partial" ? "record" : "other",
			},
			{
				...base(way, 1, 1),
				phase: "turn",
				kind: "write",
				point: "entry",
				entryType: "message",
				entryId: "reply001",
				entryFile: assistantFile,
				turnOwned: true,
			},
			{
				...base(way, 2),
				kind: "operation",
				point: "begin",
				name: "SessionMaintenance.runAutoCompaction",
				reason: "threshold",
			},
			{
				...base(way, 3),
				kind: "compaction",
				point: "threshold",
				trigger: "threshold",
				method: "soft",
				usage: 58_194,
				threshold: 50_000,
				grace: 8_192,
			},
			{ ...base(way, 4), kind: "compaction", point: "begin", trigger: "threshold", method: "soft" },
			{ ...base(way, 5), kind: "write", point: "entry", entryType: "compaction", entryId: "new00001", entryFile },
			{
				...base(way, 6),
				kind: "compaction",
				point: "written",
				trigger: "threshold",
				method: "soft",
				entryFile,
				recordFile,
				fullFoldRecordFile,
				modelFile,
				settingsFile,
				buildAt: AT,
			},
			{ ...base(way, 7), kind: "compaction", point: "end", trigger: "threshold", method: "soft" },
			{
				...base(way, 8),
				kind: "operation",
				point: "end",
				name: "SessionMaintenance.runAutoCompaction",
				reason: "threshold",
			},
		];
		return { events, snapshots, storedFile: `${prefix}/stored-session.jsonl` };
	};
	const partial = makeRun("partial");
	const full = makeRun("full");
	const sourceFile = `${RUN}/full/build-source.jsonl`;
	const source = new TextEncoder().encode(
		`${JSON.stringify(record().carried[0]!.entry)}\n${JSON.stringify({ id: "cut00001", type: "custom", parentId: "before01", customType: "synthetic-cut", data: {} })}\n`,
	);
	const provenanceFile = `${RUN}/full/provenance.json`;
	full.snapshots.set(sourceFile, source);
	full.snapshots.set(
		provenanceFile,
		new TextEncoder().encode(
			JSON.stringify({
				recordFile: `${RUN}/full/record.json`,
				sourceFile,
				buildAt: AT,
				holdsEveryEntry: true,
				baseRecordId: null,
				inputEntryCount: 2,
				sourceSha256: new Bun.CryptoHasher("sha256").update(source).digest("hex"),
			}),
		),
	);
	full.events.splice(5, 0, {
		...base("full", 5, 11),
		parentOperation: 10,
		kind: "operation",
		point: "end",
		name: "buildResumeRecordCandidate",
		reason: "full-fold",
		snapshotFile: provenanceFile,
	});
	full.events.forEach((event, index) => {
		event.order = index;
	});
	partial.snapshots.set(`${RUN}/full/record.json`, full.snapshots.get(`${RUN}/full/record.json`)!);
	const accounting: ReplayAccounting = {
		stop: 1,
		failures: [],
		reads: [],
		wholeSessionRead: false,
		yieldedBytes: 0,
		databasePayloadBytes: 0,
		databasePartFetches: 0,
		databaseSessionFetches: 0,
		databaseMetadataRows: 0,
		boundaryBytes: 0,
	};
	return {
		stop: stop(),
		plan,
		settings,
		runDir: RUN,
		exportFile: `${RUN}/work/session.jsonl`,
		partial,
		full,
		accounting,
	};
}

function changeSnapshot(
	input: ReplayCompactionVerification,
	way: ReplayWay,
	name: string,
	change: (value: Record<string, unknown>) => void,
): void {
	const snapshots = input[way].snapshots as Map<string, Uint8Array>;
	const file = name === "full-fold" ? `${RUN}/full/record.json` : `${RUN}/${way}/${name}.json`;
	const bytes = snapshots.get(file);
	if (!bytes) throw new Error("Missing synthetic snapshot");
	const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid synthetic snapshot");
	change(value as Record<string, unknown>);
	snapshots.set(file, new TextEncoder().encode(JSON.stringify(value)));
}

/** Changes the full arm's written record, its compaction entry's copy and the partial arm's copy of that oracle alike. */
function changeFullRecord(input: ReplayCompactionVerification, change: (value: Record<string, unknown>) => void): void {
	changeSnapshot(input, "full", "record", change);
	changeSnapshot(input, "partial", "full-fold", change);
	changeSnapshot(input, "full", "entry", entry => change(entry.resume as Record<string, unknown>));
}

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function codes(input: ReplayCompactionVerification): string[] {
	return verifyCompaction(input).failures.map(failure => failure.code);
}

function written(input: ReplayCompactionVerification, way: ReplayWay = "partial"): CompactionEvent {
	const event = input[way].events.find(
		(event): event is CompactionEvent => event.kind === "compaction" && event.point === "written",
	);
	if (!event) throw new Error("Missing synthetic written event");
	return event;
}

describe("recorded threshold compaction plan", () => {
	it("jumps beyond the model-specific threshold and speculation grace without replacing model capabilities", () => {
		const model = recordedModel();
		const settings = recordedSettings({
			"compaction.modelThresholdsEnabled": true,
			"compaction.modelThresholds": { [`${model.provider}/${model.id}`]: "f70000" },
		});
		const plan = compactionPlan({ model, settings, settingsFile: SETTINGS_FILE, method: "soft" });
		expect(plan.thresholdTokens).toBe(70_000);
		expect(plan.graceTokens).toBe(8_750);
		expect(plan.usage).toEqual({ input: 78_751, output: 1, cacheRead: 0, cacheWrite: 0 });
		expect(plan.model).toBe(model);
		expect(model.api).not.toBe("mock");
	});

	it("crosses the window-clamped grace cap and refuses a disabled or unavailable recorded method", () => {
		const model = recordedModel();
		const settings = recordedSettings({ "compaction.thresholdTokens": 90_000 });
		const plan = compactionPlan({ model, settings, settingsFile: SETTINGS_FILE, method: "soft" });
		expect(plan.graceTokens).toBe(1_808);
		expect(plan.usage.input).toBe(91_809);
		expect(() =>
			compactionPlan({
				model,
				settings: recordedSettings({ "compaction.enabled": false }),
				settingsFile: SETTINGS_FILE,
				method: "soft",
			}),
		).toThrow();
		expect(() => compactionPlan({ model, settings, settingsFile: SETTINGS_FILE, method: "remote" })).toThrow();
	});
});

describe("compaction process evidence", () => {
	it("accepts a durable after-turn threshold pass whose chained record decodes exactly like the full fold", () => {
		const proof = verifyCompaction(fixture());
		expect(proof.failures).toEqual([]);
		expect(JSON.stringify(proof)).not.toContain("synthetic summary");
		expect(JSON.stringify(proof)).not.toContain("synthetic-session");
	});

	it("rejects a manual compaction substituted for threshold auto-compaction", () => {
		const input = fixture();
		input.partial.events = input.partial.events.filter(
			event => event.kind !== "compaction" || event.point !== "threshold",
		);
		for (const event of input.partial.events) if (event.kind === "operation") event.name = "AgentSession.compact";
		expect(codes(input)).toContain("compaction-threshold-missing");
		expect(codes(input)).toContain("compaction-auto-operation-missing");
	});

	it("rejects usage below the actual threshold and usage still inside the speculation grace", () => {
		for (const usage of [49_999, 58_191]) {
			const input = fixture();
			for (const event of input.partial.events)
				if (event.kind === "compaction" && event.point === "threshold") event.usage = usage;
			expect(codes(input)).toContain("compaction-usage-not-beyond-grace");
		}
	});

	it("requires the completed assistant write before the threshold, not a later status label", () => {
		const input = fixture();
		input.partial.events = input.partial.events.filter(
			event => event.kind !== "write" || event.entryType !== "message",
		);
		expect(codes(input)).toContain("compaction-after-turn-unproved");
	});

	/**
	 * The partial run as a batching store (PostgreSQL) writes it: the turn's `appendMessage` operation begins and
	 * ends, the threshold fires, and only then is the assistant entry durable, its write event carrying that append's
	 * operation. `endAt` and `durableAt` name the event the append's end and the durable write go right after.
	 */
	function batched(endAt: "append" | "threshold", durableAt: "begin" | "written"): ReplayCompactionVerification {
		const input = fixture();
		const events = input.partial.events;
		const write = events.splice(1, 1)[0]!;
		const append = {
			...base("partial", 0, 1),
			phase: "turn" as const,
			kind: "operation" as const,
			name: "SessionManager.appendMessage",
		};
		events.splice(1, 0, { ...append, point: "begin" });
		const after = (point: "append" | "threshold" | "begin" | "written"): number =>
			events.findIndex(event =>
				point === "append" ? event.operation === 1 : event.kind === "compaction" && event.point === point,
			) + 1;
		events.splice(after(endAt), 0, { ...append, point: "end" });
		events.splice(after(durableAt), 0, write);
		events.forEach((event, order) => {
			event.order = order;
		});
		return input;
	}

	it("accepts an assistant entry a batching store makes durable after the threshold its append preceded", () => {
		expect(codes(batched("append", "begin"))).toEqual([]);
	});

	it("rejects an assistant appended only after the threshold, or durable only after the pass was written", () => {
		expect(codes(batched("threshold", "begin"))).toContain("compaction-after-turn-unproved");
		expect(codes(batched("append", "written"))).toContain("compaction-after-turn-unproved");
	});

	it("rejects changed capabilities, method and settings actually used by maintenance", () => {
		const input = fixture();
		changeSnapshot(input, "partial", "model", model => {
			model.input = ["text"];
			model.contextWindow = 200_000;
		});
		changeSnapshot(input, "partial", "settings", settings => {
			settings.thresholdTokens = 45_000;
		});
		written(input).method = "handoff";
		const failures = codes(input);
		expect(failures).toContain("compaction-model-mismatch");
		expect(failures).toContain("compaction-settings-mismatch");
		expect(failures).toContain("compaction-method-mismatch");
	});

	it("accepts only the stand-in address beside the recorded capabilities", () => {
		const changedPlan = fixture();
		changedPlan.plan = { ...changedPlan.plan, model: { ...changedPlan.plan.model, contextWindow: 200_000 } };
		expect(codes(changedPlan)).toContain("compaction-plan-mismatch");
		const recordedAddress = fixture();
		recordedAddress.plan = { ...recordedAddress.plan, model: recordedModel() };
		expect(codes(recordedAddress)).toContain("compaction-plan-mismatch");
		const changedCopy = fixture();
		changeSnapshot(changedCopy, "partial", "model", model => {
			model.compatConfig = {};
		});
		expect(codes(changedCopy)).toContain("compaction-model-mismatch");
	});

	it("rejects a missing durable write, full-fold snapshot or captured build clock", () => {
		const input = fixture();
		input.partial.events = input.partial.events.filter(
			event => event.kind !== "write" || event.entryType !== "compaction",
		);
		delete written(input).buildAt;
		delete written(input).fullFoldRecordFile;
		const failures = codes(input);
		expect(failures).toContain("compaction-durable-write-missing");
		expect(failures).toContain("compaction-build-clock-missing");
		expect(failures).toContain("compaction-snapshot-missing");
	});

	it("rejects reordered operation evidence and snapshots outside the confined run", () => {
		const input = fixture();
		input.partial.events[1]!.order = 9;
		written(input).recordFile = "/outside/record.json";
		const failures = codes(input);
		expect(failures).toContain("compaction-event-order");
		expect(failures).toContain("compaction-snapshot-unconfined");
	});

	it("reports a measured field and an id-shaped value as differences, never dropping or renaming them", () => {
		const input = fixture();
		changeSnapshot(input, "full", "entry", entry => {
			entry.duration = 2;
			entry.summary = "00100001";
		});
		const paths = verifyCompaction(input)
			.failures.filter(failure => failure.code === "compaction-entry-bytes-mismatch")
			.map(failure => failure.path);
		expect(paths).toContain("/summary");
		expect(paths).toContain(`/sha256:${sha256("duration")}`);
	});

	it("reports where the runs' entries part by schema pointer and digest, without renaming a minted id", () => {
		const input = fixture();
		const id = "00000000-0000-4000-8000-0000feed1002";
		changeSnapshot(input, "full", "entry", entry => {
			entry.id = id;
		});
		for (const event of input.full.events)
			if (event.kind === "write" && event.entryType === "compaction") event.entryId = id;
		input.full.events.splice(5, 0, { ...base("full", 5), kind: "write", point: "mint", mintedId: id });
		input.full.events.forEach((event, order) => {
			event.order = order;
		});
		const failures = verifyCompaction(input).failures.filter(
			failure => failure.code === "compaction-entry-bytes-mismatch",
		);
		expect(failures.map(failure => failure.path)).toEqual(["/id"]);
		expect(failures[0]!.digest).toMatch(/^[0-9a-f]{64}$/);
		expect(JSON.stringify(failures)).not.toContain("feed1002");
	});
});

describe("independent decoded record comparison", () => {
	it("rejects a full-fold label without an observed baseless full reference build", () => {
		const input = fixture();
		input.full.events = input.full.events.filter(event => event.kind !== "operation" || event.reason !== "full-fold");
		expect(codes(input)).toContain("compaction-full-fold-provenance-missing");
	});

	it("checks the actual full-fold source digest, cut count and absence of previous records", () => {
		const input = fixture();
		const sourceFile = `${RUN}/full/build-source.jsonl`;
		const source = new TextEncoder().encode(
			`${JSON.stringify({ type: "compaction", id: "before01", resume: record() })}\n${JSON.stringify({ type: "custom", id: "cut00001" })}\n`,
		);
		input.full.snapshots.set(sourceFile, source);
		changeSnapshot(input, "full", "provenance", value => {
			value.inputEntryCount = 3;
		});
		const failures = codes(input);
		expect(failures).toContain("compaction-full-fold-source-digest");
		expect(failures).toContain("compaction-full-fold-source-count");
		expect(failures).toContain("compaction-full-fold-source-has-record");
	});

	it("rejects a partial-path reference and a build clock different from the measured partial build", () => {
		const input = fixture();
		for (const event of input.full.events) if (event.kind === "open") event.path = "partial";
		changeSnapshot(input, "full", "provenance", value => {
			value.buildAt = AT + 1;
		});
		const failures = codes(input);
		expect(failures).toContain("compaction-full-reference-not-full");
		expect(failures).toContain("compaction-full-fold-provenance-invalid");
	});

	for (const [component, change, pointer] of [
		[
			"entryCount",
			(value: Record<string, unknown>) => {
				const ids = new IdSetWriter();
				ids.add("before01");
				ids.add("extra001");
				value.entryCount = 2;
				value.ids = ids.finish();
			},
			"/entryCount",
		],
		[
			"cutEntryId",
			(value: Record<string, unknown>) => {
				value.cutEntryId = "othercut";
			},
			"/cutEntryId",
		],
		[
			"builtAt",
			(value: Record<string, unknown>) => {
				value.builtAt = AT + 1;
			},
			"/builtAt",
		],
		[
			"carried",
			(value: Record<string, unknown>) => {
				value.carried = [];
			},
			"/carried/length",
		],
		[
			"reducers",
			(value: Record<string, unknown>) => {
				value.reducers = {
					digest: "synthetic-reducers",
					states: { "test.reducer": encodeReducerState({ count: 8 }) },
				};
			},
			"/reducers/states/test.reducer",
		],
		[
			"ids",
			(value: Record<string, unknown>) => {
				const ids = new IdSetWriter();
				ids.add("changed1");
				value.ids = ids.finish();
			},
			"/ids/bits",
		],
	] as const) {
		it(`reports a changed full-fold ${component} at its pointer instead of comparing a chained record with itself`, () => {
			const input = fixture();
			changeFullRecord(input, change);
			const failures = verifyCompaction(input).failures;
			expect(
				failures
					.filter(failure => failure.code === "compaction-record-bytes-mismatch")
					.map(failure => failure.path),
			).toContain(pointer);
			expect(
				failures.filter(failure => failure.code === "compaction-entry-bytes-mismatch").map(failure => failure.path),
			).toContain(`/resume${pointer}`);
		});
	}

	it("compares decoded reducer states and id-set bits, naming the reducer and byte but hashing state keys", () => {
		const reducers = fixture();
		changeFullRecord(reducers, value => {
			value.reducers = {
				digest: "synthetic-reducers",
				states: { "test.reducer": encodeReducerState({ count: 8 }) },
			};
		});
		expect(
			verifyCompaction(reducers)
				.failures.filter(failure => failure.code === "compaction-record-full-fold-mismatch")
				.map(failure => failure.path),
		).toEqual([`/reducers/states/test.reducer/sha256:${sha256("count")}`]);
		const ids = fixture();
		changeFullRecord(ids, value => {
			const writer = new IdSetWriter();
			writer.add("changed1");
			value.ids = writer.finish();
		});
		const paths = verifyCompaction(ids)
			.failures.filter(failure => failure.code === "compaction-record-full-fold-mismatch")
			.map(failure => failure.path);
		expect(paths.length).toBeGreaterThan(0);
		for (const path of paths) expect(path).toMatch(/^\/ids\/bits\/\d+$/);
	});

	it("rejects a record snapshot that differs from the actual compaction entry", () => {
		const input = fixture();
		changeSnapshot(input, "partial", "record", value => {
			value.carried = [];
		});
		expect(codes(input)).toContain("compaction-entry-record-mismatch");
	});

	it("rejects an id-set omission rather than dropping its bits from comparisons", () => {
		const input = fixture();
		changeSnapshot(input, "partial", "record", value => {
			delete value.ids;
		});
		expect(codes(input)).toContain("compaction-record-id-set-missing");
	});
});

describe("compaction whole-read exceptions", () => {
	it("does not treat a load's own error id as the reducer refusal that caused it", () => {
		const input = fixture();
		const event = written(input);
		event.exception = "reducer-refusal";
		event.exceptionEvidenceFile = `${RUN}/partial/exception.json`;
		input.partial.snapshots.set(
			event.exceptionEvidenceFile,
			new TextEncoder().encode(JSON.stringify({ operation: 10, loadId: 1, refusalErrorId: 99 })),
		);
		input.partial.events.splice(
			5,
			0,
			{
				...base("partial", 5, 20),
				parentOperation: 10,
				kind: "throw",
				errorId: 99,
				reducer: "test.reducer",
				caller: "buildResumeRecordCandidate",
				reason: "folded reducer is not exact",
			},
			{
				...base("partial", 6, 20),
				parentOperation: 10,
				kind: "operation",
				point: "error",
				name: "buildResumeRecordCandidate",
				reducer: "test.reducer",
				errorId: 99,
			},
			{
				...base("partial", 7, 20),
				parentOperation: 10,
				kind: "load",
				point: "begin",
				loadId: 1,
				reason: "folded reducer is not exact",
				errorId: 99,
			},
			{
				...base("partial", 8, 30),
				parentOperation: 20,
				kind: "storage",
				point: "begin",
				readId: 1,
				method: "readText",
				path: `${RUN}/session`,
				requested: null,
			},
		);
		input.partial.events.forEach((item, index) => {
			item.order = index;
		});
		input.accounting.reads.push({
			operation: 30,
			readId: 1,
			cause: "folded reducer is not exact",
			whole: true,
			allowed: false,
			bytes: 2000,
			fetches: 1,
			ranges: [{ start: 0, bytes: 2000 }],
		});
		const failures = codes(input);
		expect(failures).toContain("compaction-unapproved-load");
		expect(failures).toContain("compaction-unapproved-whole-read");
	});

	it("accepts an exception's exact direct whole read but not another read id", () => {
		const input = fixture();
		const event = written(input);
		event.exception = "shake-rewrite";
		event.exceptionEvidenceFile = `${RUN}/partial/exception.json`;
		input.partial.snapshots.set(
			event.exceptionEvidenceFile,
			new TextEncoder().encode(JSON.stringify({ operation: 10, readId: 1, rewriteOperation: 20 })),
		);
		input.partial.events.splice(
			5,
			0,
			{ ...base("partial", 5, 20), parentOperation: 10, kind: "operation", point: "begin", name: "shake" },
			{
				...base("partial", 6, 20),
				parentOperation: 10,
				kind: "storage",
				point: "begin",
				readId: 1,
				method: "readText",
				path: `${RUN}/session`,
				requested: null,
				reason: "shake the whole branch",
			},
		);
		input.partial.events.forEach((item, index) => {
			item.order = index;
		});
		input.accounting.reads.push({
			operation: 20,
			readId: 1,
			cause: "shake the whole branch",
			whole: true,
			allowed: false,
			bytes: 2000,
			fetches: 1,
			ranges: [{ start: 0, bytes: 2000 }],
		});
		expect(codes(input)).toEqual([]);
		changeSnapshot(input, "partial", "exception", evidence => {
			evidence.readId = 2;
		});
		expect(codes(input)).toContain("compaction-unapproved-whole-read");
	});

	for (const kind of [
		"unreadable-native",
		"before-compact-handler",
		"reducer-refusal",
		"shake-rewrite",
		"dead-end-rewrite",
		"native-replay-through",
	] as const) {
		it(`requires actual ${kind} cause evidence before permitting the exact load`, () => {
			const input = fixture();
			const events = input.partial.events;
			const snapshots = input.partial.snapshots;
			const event = written(input);
			event.exception = kind;
			const evidence: Record<string, unknown> = { operation: 10, loadId: 1 };
			const extra: ReplayEvent[] = [];
			let reason = "prepare a compaction that starts before the cut";
			let causeErrorId: number | undefined;
			if (kind === "before-compact-handler") {
				reason = "give session_before_compact handlers the whole branch";
				evidence.handlerOperation = 20;
				extra.push({
					...base("partial", 5, 20),
					parentOperation: 10,
					kind: "operation",
					point: "begin",
					name: "session_before_compact",
				});
			} else if (kind === "reducer-refusal") {
				reason = "folded reducer is not exact";
				causeErrorId = 99;
				evidence.refusalErrorId = 99;
				extra.push(
					{
						...base("partial", 5, 20),
						parentOperation: 10,
						kind: "throw",
						errorId: 99,
						reducer: "test.reducer",
						caller: "buildResumeRecordCandidate",
						reason,
					},
					{
						...base("partial", 6, 20),
						parentOperation: 10,
						kind: "operation",
						point: "error",
						name: "buildResumeRecordCandidate",
						reducer: "test.reducer",
						errorId: 99,
					},
				);
			} else if (kind === "shake-rewrite" || kind === "dead-end-rewrite") {
				reason = kind === "shake-rewrite" ? "shake the whole branch" : "drop images from the whole branch";
				evidence.rewriteOperation = 20;
				extra.push({
					...base("partial", 5, 20),
					parentOperation: 10,
					kind: "operation",
					point: "begin",
					name: kind === "shake-rewrite" ? "shake" : "dropImages",
					...(kind === "dead-end-rewrite" && { reason: "dead-end" }),
				});
			} else {
				const previous: CompactionEntry = {
					type: "compaction",
					id: "previous",
					parentId: "oldreply",
					timestamp: new Date(AT - 60_000).toISOString(),
					firstKeptEntryId: "",
					summary: "synthetic native",
					tokensBefore: 100,
					preserveData: {
						openaiRemoteCompaction: {
							provider: "openai",
							replacementHistory: [],
							compactionItem: { type: "compaction", encrypted_content: "synthetic" },
						},
					},
					...(kind === "native-replay-through" && { providerReplayThroughEntryId: "through1" }),
				};
				const previousFile = `${RUN}/partial/previous.json`;
				evidence.previousCompactionFile = previousFile;
				snapshots.set(previousFile, new TextEncoder().encode(JSON.stringify(previous)));
				if (kind === "native-replay-through") {
					const firstFile = `${RUN}/partial/first-held.json`;
					evidence.firstHeldEntryFile = firstFile;
					snapshots.set(
						firstFile,
						new TextEncoder().encode(
							JSON.stringify({ type: "message", id: input.stop.cut.id, parentId: "through1" }),
						),
					);
				}
			}
			extra.push(
				{
					...base("partial", 7, 20),
					parentOperation: 10,
					kind: "load",
					point: "begin",
					loadId: 1,
					reason,
					causeErrorId,
				},
				{
					...base("partial", 8, 30),
					parentOperation: 20,
					kind: "storage",
					point: "begin",
					readId: 1,
					method: "readText",
					path: `${RUN}/session`,
					requested: null,
				},
				{
					...base("partial", 9, 20),
					parentOperation: 10,
					kind: "load",
					point: "end",
					loadId: 1,
					reason,
					causeErrorId,
				},
			);
			event.exceptionEvidenceFile = `${RUN}/partial/exception.json`;
			snapshots.set(event.exceptionEvidenceFile, new TextEncoder().encode(JSON.stringify(evidence)));
			events.splice(4, 0, ...extra);
			events.forEach((item, index) => {
				item.order = index + 1;
			});
			input.accounting.reads.push({
				operation: 30,
				readId: 1,
				cause: reason,
				whole: true,
				allowed: false,
				bytes: 2000,
				fetches: 1,
				ranges: [{ start: 0, bytes: 2000 }],
			});
			expect(codes(input)).toEqual([]);
			snapshots.set(
				event.exceptionEvidenceFile,
				new TextEncoder().encode(JSON.stringify({ operation: 999, loadId: 1 })),
			);
			expect(codes(input)).toContain("compaction-exception-unproved");
			expect(codes(input)).toContain("compaction-unapproved-load");
		});
	}

	it("recognizes a native replay-through entry immediately before the cut without requiring a history load", () => {
		const input = fixture();
		const event = written(input);
		event.exception = "native-replay-through";
		event.exceptionEvidenceFile = `${RUN}/partial/exception.json`;
		input.partial.snapshots.set(
			`${RUN}/partial/previous.json`,
			new TextEncoder().encode(
				JSON.stringify({
					type: "compaction",
					id: "previous",
					providerReplayThroughEntryId: "through1",
					preserveData: { anthropicCompaction: { provider: "anthropic", content: "synthetic native" } },
				}),
			),
		);
		input.partial.snapshots.set(
			`${RUN}/partial/first-held.json`,
			new TextEncoder().encode(JSON.stringify({ id: input.stop.cut.id, parentId: "through1" })),
		);
		input.partial.snapshots.set(
			event.exceptionEvidenceFile,
			new TextEncoder().encode(
				JSON.stringify({
					operation: 10,
					previousCompactionFile: `${RUN}/partial/previous.json`,
					firstHeldEntryFile: `${RUN}/partial/first-held.json`,
				}),
			),
		);
		expect(codes(input)).toEqual([]);
		changeSnapshot(input, "partial", "first-held", value => {
			value.parentId = "not-through";
		});
		expect(codes(input)).toContain("compaction-exception-unproved");
	});

	it("does not authorize a sibling caller's read with a proved rewrite exception", () => {
		const input = fixture();
		const event = written(input);
		event.exception = "shake-rewrite";
		event.exceptionEvidenceFile = `${RUN}/partial/exception.json`;
		input.partial.snapshots.set(
			event.exceptionEvidenceFile,
			new TextEncoder().encode(JSON.stringify({ operation: 10, loadId: 1, rewriteOperation: 20 })),
		);
		input.partial.events.splice(
			4,
			0,
			{ ...base("partial", 5, 20), parentOperation: 10, kind: "operation", point: "begin", name: "shake" },
			{
				...base("partial", 6, 20),
				parentOperation: 10,
				kind: "load",
				point: "begin",
				loadId: 1,
				reason: "shake the whole branch",
			},
			{
				...base("partial", 7, 30),
				parentOperation: 10,
				kind: "storage",
				point: "begin",
				readId: 1,
				method: "readText",
				path: `${RUN}/session`,
				requested: null,
			},
		);
		input.partial.events.forEach((item, index) => {
			item.order = index + 1;
		});
		input.accounting.reads.push({
			operation: 30,
			readId: 1,
			cause: "other",
			whole: true,
			allowed: false,
			bytes: 2000,
			fetches: 1,
			ranges: [{ start: 0, bytes: 2000 }],
		});
		expect(codes(input)).toContain("compaction-unapproved-whole-read");
	});

	it("fails missing per-read attribution and accounting failures instead of assuming a bounded read", () => {
		const input = fixture();
		input.partial.events.splice(4, 0, {
			...base("partial", 5, 20),
			parentOperation: 10,
			kind: "storage",
			point: "begin",
			readId: 1,
			method: "readRange",
			path: `${RUN}/session`,
			requested: { start: 1200, bytes: 100 },
		});
		input.partial.events.forEach((item, index) => {
			item.order = index + 1;
		});
		input.accounting.failures.push({ stop: 1, code: "missing-attribution" });
		const failures = codes(input);
		expect(failures).toContain("compaction-read-unclassified");
		expect(failures).toContain("compaction-accounting-failed");
	});

	it("fails a maintenance read whose phase is known but whose operation ancestry is missing", () => {
		const input = fixture();
		input.partial.events.splice(5, 0, {
			...base("partial", 5, 999),
			kind: "storage",
			point: "begin",
			readId: 1,
			method: "readRange",
			path: `${RUN}/session`,
			requested: { start: 1200, bytes: 100 },
		});
		input.partial.events.forEach((item, index) => {
			item.order = index;
		});
		expect(codes(input)).toContain("compaction-read-unattributed");
	});

	it("does not excuse an unsupported whole read with an exception label", () => {
		const input = fixture();
		written(input).exception = "before-compact-handler";
		input.partial.events.splice(4, 0, {
			...base("partial", 5, 20),
			parentOperation: 10,
			kind: "load",
			point: "begin",
			loadId: 1,
			reason: "unrelated caller",
		});
		input.partial.events.forEach((event, index) => {
			event.order = index + 1;
		});
		expect(codes(input)).toContain("compaction-exception-unproved");
		expect(codes(input)).toContain("compaction-unapproved-load");
	});

	it("rejects a pre-cut storage fetch that the accounting consumer identified even without a load", () => {
		const input = fixture();
		input.partial.events.splice(4, 0, {
			...base("partial", 5, 20),
			parentOperation: 10,
			kind: "storage",
			point: "begin",
			readId: 1,
			method: "readRange",
			path: `${RUN}/session`,
			requested: { start: 0, bytes: 2000 },
		});
		input.partial.events.forEach((event, index) => {
			event.order = index + 1;
		});
		input.accounting.reads.push({
			operation: 20,
			readId: 1,
			cause: "unknown",
			whole: true,
			allowed: false,
			bytes: 2000,
			fetches: 1,
			ranges: [{ start: 0, bytes: 2000 }],
		});
		expect(codes(input)).toContain("compaction-unapproved-whole-read");
	});
});

describe("memory transcript proofs", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-proofs-"));
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
	const line = (value: unknown): Buffer => Buffer.from(`${JSON.stringify(value)}\n`);
	/** The proof of `bytes`' lines from `from` to `end`, built with the product's own helpers as the expected value. */
	const productProof = (bytes: Buffer, from: number, end: number): number => {
		let proof = 0;
		for (let start = from; start < end;) {
			const next = bytes.indexOf(10, start) + 1;
			const hash = storedLineHash(hashedStoredLine(start, next - start, bytes.subarray(start, next - 1)))!;
			proof = addStoredLineTerm(proof, storedLineTerm(start, next - start, hash));
			start = next;
		}
		return proof;
	};
	let runs = 0;
	/**
	 * A stop whose prefix holds a memory item's line, an older compaction with its record and one more line; the run
	 * writes a line and the cut. The full way's store serves the older compaction without its record, padded to its
	 * length, as the reference view does, so the ways' proofs differ while each is the proof of its own bytes.
	 * `change` alters the bytes after the proofs are taken; `fullState` alters the full way's state.
	 */
	function scenario(
		options: {
			change?: (bytes: { partial: Buffer; full: Buffer; work: Buffer }, end: number) => void;
			fullState?: (state: Record<string, unknown>) => void;
		} = {},
	): Fixture {
		const input = fixture();
		const item = line({ type: "custom", id: "item0001", customType: "synthetic-memory", data: {} });
		const recorded = line({ type: "compaction", id: "older001", resume: { synthetic: "record".repeat(8) } });
		const stripped = Buffer.from(JSON.stringify({ type: "compaction", id: "older001" }));
		const reference = Buffer.concat([
			stripped,
			Buffer.alloc(recorded.length - 1 - stripped.length, " "),
			Buffer.from("\n"),
		]);
		const after = line({ type: "custom", id: "after001", customType: "synthetic", data: {} });
		const written = line({ type: "custom", id: "written1", customType: "synthetic", data: {} });
		const cut = line({ type: "custom", id: "cut00001", customType: "synthetic-cut", data: {} });
		const end = item.length + recorded.length + after.length;
		const bytes = {
			partial: Buffer.concat([item, recorded, after, written, cut]),
			full: Buffer.concat([item, reference, after, written, cut]),
			work: Buffer.concat([item, recorded, after, line({ type: "custom", id: "future01" })]),
		};
		const proofEnd = end + written.length;
		const proofs = { partial: productProof(bytes.partial, 0, proofEnd), full: productProof(bytes.full, 0, proofEnd) };
		expect(proofs.partial).not.toBe(proofs.full);
		options.change?.(bytes, end);
		const folder = path.join(dir, String(++runs));
		fs.mkdirSync(folder);
		input.exportFile = path.join(folder, "work.jsonl");
		fs.writeFileSync(input.exportFile, bytes.work);
		input.stop = { ...input.stop, end };
		for (const way of ["partial", "full"] as const) {
			input[way].storedFile = path.join(folder, `${way}.jsonl`);
			fs.writeFileSync(input[way].storedFile, bytes[way]);
			const state: Record<string, unknown> = {
				items: { item0001: { order: 0, line: { start: 0, bytes: item.length }, proof: proofs[way] } },
				proofEnd,
			};
			if (way === "full") options.fullState?.(state);
			const set = (value: Record<string, unknown>) => {
				(value.reducers as { states: Record<string, string> }).states["core.memory-transcript"] =
					encodeReducerState(state);
			};
			if (way === "full") changeFullRecord(input, set);
			else {
				changeSnapshot(input, "partial", "record", set);
				changeSnapshot(input, "partial", "entry", entry => set(entry.resume as Record<string, unknown>));
			}
		}
		let at = end;
		for (const [name, content] of [
			["written1", written],
			["cut00001", cut],
		] as const) {
			const entryFile = `${RUN}/partial/${name}-line.jsonl`;
			input.partial.snapshots.set(entryFile, content);
			input.partial.events.splice(1, 0, {
				...base("partial", 1, 2),
				phase: "turn",
				kind: "write",
				point: "entry",
				entryType: "custom_message",
				entryId: name,
				entryFile,
				stored: { id: name, index: 1, start: at, bytes: content.length, digest: sha256(content.toString()) },
			});
			at += content.length;
		}
		input.partial.events.forEach((event, order) => {
			event.order = order;
		});
		return input;
	}

	it("checks each way's proofs against its own stored bytes and leaves them out of the comparison", () => {
		expect(codes(scenario())).toEqual([]);
	});

	it("fails only the proof of the way whose stored line between the item and the cut changed by one byte", () => {
		const failures = verifyCompaction(
			scenario({
				change: (bytes, end) => {
					bytes.full[end - 2]! ^= 1;
				},
			}),
		).failures;
		expect(failures.map(failure => [failure.code, failure.way, failure.path])).toEqual([
			[
				"compaction-proof-recompute-mismatch",
				"full",
				`/reducers/states/core.memory-transcript/items/sha256:${sha256("item0001")}/proof`,
			],
		]);
	});

	it("fails a partial proof the export's real bytes do not give", () => {
		const failures = codes(
			scenario({
				change: (bytes, end) => {
					bytes.work[end - 2]! ^= 1;
				},
			}),
		);
		expect(failures).toEqual(["compaction-proof-export-mismatch"]);
	});

	it("still compares every other field of the memory transcript state across the ways", () => {
		const failures = verifyCompaction(
			scenario({
				fullState: state => {
					(state.items as Record<string, Record<string, unknown>>).item0001!.order = 1;
				},
			}),
		).failures;
		const recordPaths = failures
			.filter(failure => failure.code === "compaction-record-bytes-mismatch")
			.map(failure => failure.path);
		expect(recordPaths.length).toBeGreaterThan(0);
		for (const pointer of recordPaths) expect(pointer).toStartWith("/reducers/states/core.memory-transcript");
		expect(failures.map(failure => failure.code)).toContain("compaction-record-full-fold-mismatch");
	});

	it("rejects a proof end that is not the cut's line", () => {
		expect(
			codes(
				scenario({
					change: bytes => {
						for (const way of ["partial", "full"] as const) {
							const at = bytes[way].indexOf("cut00001");
							bytes[way].write("cut00002", at);
						}
					},
				}),
			),
		).toContain("compaction-proof-end-not-cut");
	});
});

describe("fixed id candidate guard", () => {
	it("rejects both a full UUID and a short id the record may hold", () => {
		const first = "00000000-0000-4000-8000-0000feed0001";
		const second = "00000000-0000-4000-8000-0000feed0002";
		const ids = new IdSetWriter();
		ids.add(first);
		ids.add("feed0002");
		const value = record();
		value.ids = ids.finish();
		const allowed = replayIdCandidateAllowed(value, new Set(["feed0003"]));
		expect(allowed(first)).toBe(false);
		expect(allowed(second)).toBe(false);
		expect(allowed("00000000-0000-4000-8000-0000feed0003")).toBe(false);
		expect(allowed("00000000-0000-4000-8000-0000feed0004")).toBe(true);
	});

	it("skips a filter false positive even when no recorded id equals the candidate", () => {
		const value = record();
		value.ids = { count: 1, bits: Bun.zstdCompressSync(new Uint8Array(32 * 1024).fill(255)).toString("base64") };
		expect(replayIdCandidateAllowed(value)("00000000-0000-4000-8000-0000feed0004")).toBe(false);
	});

	it("rejects an absent id set and malformed candidates before the minter can cause a history load", () => {
		const value = record();
		delete value.ids;
		expect(() => replayIdCandidateAllowed(value)).toThrow();
		expect(replayIdCandidateAllowed(record())("not-a-uuid")).toBe(false);
	});
});
