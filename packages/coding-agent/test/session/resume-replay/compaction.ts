import * as fs from "node:fs";
import * as path from "node:path";
import {
	calculateContextTokens,
	getAnthropicCompactionPayload,
	getPreservedOpenAiRemoteCompactionData,
	remotePreserveReusable,
	resolveThresholdTokens,
} from "@oh-my-pi/pi-agent-core/compaction";
import { getCompactionV2PreserveData } from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { isRecord, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import type { ScopeLike } from "../../../src/config/registry";
import { memoryTranscriptReducer } from "../../../src/hindsight/memory-transcript";
import {
	canUseRemoteCompaction,
	type CompactionMethod,
	resolveCompactionMethodOrder,
	resolveMethodSettings,
} from "../../../src/session/compaction-methods";
import { resolveModelCompactionSettings } from "../../../src/session/model-compaction-threshold";
import { readResumeIdSet, RESUME_RECORD_MAX_BYTES } from "../../../src/session/resume-record";
import { decodeResumeIdSetBits, validatedResumeRecord } from "../../../src/session/resume-record-validation";
import type { CompactionEntry, ResumeRecord } from "../../../src/session/session-entries";
import { decodeEncodedJson, decodeReducerState } from "../../../src/session/session-reducers";
import { type PackedOrigins, unpackOrigins, usageReducer } from "../../../src/session/session-usage";
import { resolveSpeculationLeadTokens, SPECULATION_LEAD_MIN_TOKENS } from "../../../src/session/speculation-lead";
import { diffJsonPointers, sha256 } from "./compare";
import type {
	CompactionEvent,
	LoadEvent,
	OperationEvent,
	ReplayAccounting,
	ReplayCompactionPlan,
	ReplayCompactionProof,
	ReplayEvent,
	ReplayFailure,
	ReplayStop,
	ReplayWay,
	StorageEvent,
	ThrowEvent,
	WriteEvent,
} from "./contracts";
import { REPLAY_MODEL_BASE_URL } from "./network-guard";

export interface ReplayCompactionPlanInput {
	model: Model;
	settings: ScopeLike;
	settingsFile: string;
	method: CompactionMethod;
	contextWindow?: number;
}

export interface ReplayCompactionRun {
	events: readonly ReplayEvent[];
	snapshots: ReadonlyMap<string, Uint8Array>;
	/** The session's stored bytes once the way's process exited: its prefix as written, then its written lines. */
	storedFile: string;
}

export interface ReplayCompactionVerification {
	stop: ReplayStop;
	plan: ReplayCompactionPlan;
	settings: ScopeLike;
	runDir: string;
	/** The exported session: the partial way's store holds its bytes through `stop.end` as written. */
	exportFile: string;
	partial: ReplayCompactionRun;
	full: ReplayCompactionRun;
	accounting: ReplayAccounting;
}

export interface ReplayCompactionExceptionEvidence {
	operation: number;
	loadId?: number;
	readId?: number;
	previousCompactionFile?: string;
	firstHeldEntryFile?: string;
	handlerOperation?: number;
	refusalErrorId?: number;
	rewriteOperation?: number;
}

export interface ReplayCompactionFullFoldProvenance {
	recordFile: string;
	sourceFile: string;
	buildAt: number;
	holdsEveryEntry: true;
	baseRecordId: null;
	inputEntryCount: number;
	sourceSha256: string;
}

export function compactionPlan(input: ReplayCompactionPlanInput): ReplayCompactionPlan {
	const { model, settingsFile, method } = input;
	const settings = resolveModelCompactionSettings(input.settings, model);
	const contextWindow = input.contextWindow ?? model.contextWindow ?? 0;
	const methods = resolveCompactionMethodOrder(settings.methodOrder);
	const available =
		methods.includes(method) &&
		(method === "remote"
			? canUseRemoteCompaction(model, resolveMethodSettings(settings, method))
			: method === "snapcompact"
				? sendsImageInputOnWire(model)
				: true);
	if (
		!settings.enabled ||
		!available ||
		!Number.isSafeInteger(contextWindow) ||
		contextWindow <= 0 ||
		contextWindow > (model.contextWindow ?? 0) ||
		settings.experimentalContextManagement
	) {
		throw new Error("compaction-plan-unavailable");
	}
	const thresholdTokens = resolveThresholdTokens(contextWindow, settings);
	const graceCap = Math.min(
		thresholdTokens + resolveSpeculationLeadTokens(thresholdTokens),
		contextWindow - SPECULATION_LEAD_MIN_TOKENS,
	);
	const graceTokens = Math.max(0, graceCap - thresholdTokens);
	const inputTokens = Math.floor(thresholdTokens + graceTokens) + 1;
	if (!Number.isSafeInteger(inputTokens) || inputTokens >= contextWindow)
		throw new Error("compaction-plan-no-headroom");
	return {
		model,
		usage: { input: inputTokens, output: 1, cacheRead: 0, cacheWrite: 0 },
		thresholdTokens,
		graceTokens,
		settingsFile,
		method,
		contextWindow,
	};
}

export function replayIdCandidateAllowed(
	record: ResumeRecord,
	heldIds: ReadonlySet<string> = new Set(),
): (uuid: string) => boolean {
	if (!record.ids) throw new Error("compaction-id-set-missing");
	const maybeHeld = readResumeIdSet(record.ids);
	const carriedIds = new Set(record.carried.map(copy => copy.entry.id));
	carriedIds.add(record.cutEntryId);
	return uuid => {
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) return false;
		const short = uuid.slice(-8);
		return (
			!maybeHeld(uuid) &&
			!maybeHeld(short) &&
			!heldIds.has(uuid) &&
			!heldIds.has(short) &&
			!carriedIds.has(uuid) &&
			!carriedIds.has(short)
		);
	};
}

interface ObservedCompaction {
	run: ReplayCompactionRun;
	way: ReplayWay;
	written: CompactionEvent;
	operation: OperationEvent;
	entry: CompactionEntry;
	record: ResumeRecord;
	entryBytes: Uint8Array;
	recordBytes: Uint8Array;
}

interface PointerFields {
	readonly [key: string]: PointerSchema;
}

/**
 * Which keys a difference's pointer may name: the stored schema of a compaction entry and its record. `names` keys are
 * registry names (reducer ids). Every other key, and every key below a `true` leaf, can come from session data, so a
 * pointer shows it only as its SHA-256.
 */
type PointerSchema = PointerFields | true | "names";

const RECORD_POINTERS: PointerFields = {
	version: true,
	sessionId: true,
	rules: true,
	storeMaskRules: true,
	builtAt: true,
	entryCount: true,
	cutEntryId: true,
	ids: { count: true, bits: true },
	reducers: { digest: true, states: "names" },
	carried: true,
};

const ENTRY_POINTERS: PointerFields = {
	type: true,
	id: true,
	parentId: true,
	timestamp: true,
	summary: true,
	shortSummary: true,
	firstKeptEntryId: true,
	tokensBefore: true,
	tokensAfter: true,
	method: true,
	providerReplayThroughEntryId: true,
	details: true,
	preserveData: true,
	fromExtension: true,
	warning: true,
	resume: RECORD_POINTERS,
	resumeLeftOut: true,
};

/** JSON pointers, at most six, where `left` and `right` part, with keys shown as `schema` allows. */
function schemaPointers(left: unknown, right: unknown, schema: PointerSchema, at: string): string[] {
	if (Bun.deepEquals(left, right)) return [];
	if (schema === true)
		return diffJsonPointers(left, right).map(pointer => (pointer === "/" ? at || "/" : `${at}${pointer}`));
	if (!isRecord(left) || !isRecord(right) || Array.isArray(left) || Array.isArray(right)) return [at || "/"];
	const out: string[] = [];
	for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
		const child = schema === "names" ? true : Object.hasOwn(schema, key) ? schema[key] : undefined;
		const shown = child === undefined ? `sha256:${sha256(key)}` : key.replaceAll("~", "~0").replaceAll("/", "~1");
		out.push(...schemaPointers(left[key], right[key], child ?? true, `${at}/${shown}`));
		if (out.length >= 6) break;
	}
	return out.slice(0, 6);
}

/**
 * A compaction record as the proof compares it: its id set's bits and every reducer state decoded, the usage
 * reducer's packed origins unpacked beside them. Throws on a record whose id set or a state does not decode.
 */
export function decodedCompactionRecord(record: ResumeRecord): unknown {
	if (!record.ids) throw new Error("compaction-record-id-set-missing");
	return {
		...record,
		ids: { count: record.ids.count, bits: Array.from(decodeResumeIdSetBits(record.ids.bits)) },
		reducers: {
			digest: record.reducers.digest,
			states: Object.fromEntries(
				Object.keys(record.reducers.states).map(id => {
					const state = decodeReducerState(record.reducers, id);
					if (id !== usageReducer.id) return [id, state];
					if (
						!isRecord(state) ||
						!isRecord(state.origins) ||
						!isRecord(state.origins.older) ||
						!isRecord(state.origins.newer)
					)
						throw new Error("usage-state-invalid");
					const older = unpackOrigins(state.origins.older as unknown as PackedOrigins);
					const newer = unpackOrigins(state.origins.newer as unknown as PackedOrigins);
					if (!older || !newer) throw new Error("usage-origins-invalid");
					return [id, { ...state, origins: { ...state.origins, decodedOlder: older, decodedNewer: newer } }];
				}),
			),
		},
	};
}

/** Memory transcript proofs are sums of stored line terms modulo this: 52 bits, exact in a double. */
const PROOF_MODULUS = 2 ** 52;
const PROOF_MASK = BigInt(PROOF_MODULUS - 1);
const MEMORY_TRANSCRIPT = memoryTranscriptReducer.id;

/**
 * The term of the stored line at `start` (its bytes, line ending included) in a memory transcript proof: the 52-bit
 * wyhash of its bytes before the line ending, bound to its place and size. Computed here from the bytes, apart from
 * the product's own helpers, so the check does not take the product's word for what a line contributes.
 */
function proofTerm(start: number, line: Uint8Array): number {
	const content = line[line.length - 1] === 10 ? line.subarray(0, line.length - 1) : line;
	const hash = Bun.hash.wyhash(content) & PROOF_MASK;
	return Number(Bun.hash.wyhash(`${hash}:${line.length}`, BigInt(start)) & PROOF_MASK);
}

interface StoredLine {
	start: number;
	/** The line's bytes, valid until the next line is taken. */
	line: Uint8Array;
}

/** The lines of `file` from byte `from`, read as the start of a line, up to byte `until`. */
function* fileLines(file: string, from: number, until = Number.POSITIVE_INFINITY): Generator<StoredLine> {
	const fd = fs.openSync(file, "r");
	try {
		const chunk = Buffer.alloc(4 * 1024 * 1024);
		let carry = Buffer.alloc(0);
		let start = from;
		let position = from;
		for (;;) {
			const read =
				position < until ? fs.readSync(fd, chunk, 0, Math.min(chunk.length, until - position), position) : 0;
			if (read === 0) {
				if (carry.length > 0) yield { start, line: carry };
				return;
			}
			position += read;
			const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
			let offset = 0;
			for (let newline = data.indexOf(10); newline !== -1; newline = data.indexOf(10, offset)) {
				yield { start, line: data.subarray(offset, newline + 1) };
				start += newline + 1 - offset;
				offset = newline + 1;
			}
			carry = Buffer.from(data.subarray(offset));
		}
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The partial way's lines from byte `from` as the export gives them: the exported bytes through `stop.end`, then the
 * lines the way wrote, from their snapshots in stored order. A gap in the written lines ends them.
 */
function* exportLines(input: ReplayCompactionVerification, from: number): Generator<StoredLine> {
	let at = from;
	for (const line of fileLines(input.exportFile, from, input.stop.end)) {
		yield line;
		at = line.start + line.line.length;
	}
	const writes = input.partial.events
		.filter((event): event is WriteEvent => event.kind === "write" && event.point === "entry" && !!event.stored)
		.sort((a, b) => a.stored!.start - b.stored!.start);
	for (const write of writes) {
		if (write.stored!.start < at) continue;
		const line = write.entryFile ? input.partial.snapshots.get(write.entryFile) : undefined;
		if (write.stored!.start !== at || !line) return;
		yield { start: at, line };
		at += line.length;
	}
}

/**
 * `record` (a stored record or a decoded one) with its memory transcript state decoded and its items' `proof`s left
 * out. A proof binds its way's own stored bytes, which differ between the ways where the full way's reference serves
 * a compaction line without its record, so each way's proofs are checked against that way's bytes (`proofs`) and
 * every other field of the state is compared across the ways. A state that does not decode stays as stored.
 */
function withoutMemoryProofs(record: unknown): unknown {
	if (!isRecord(record) || !isRecord(record.reducers) || !isRecord(record.reducers.states)) return record;
	const states = record.reducers.states;
	const stored = states[MEMORY_TRANSCRIPT];
	let state: unknown;
	try {
		state = typeof stored === "string" ? decodeEncodedJson(stored) : stored;
	} catch {
		return record;
	}
	if (!isRecord(state) || !isRecord(state.items)) return record;
	const items = Object.fromEntries(
		Object.entries(state.items).map(([id, item]) => {
			if (!isRecord(item)) return [id, item];
			const { proof: _proof, ...rest } = item;
			return [id, rest];
		}),
	);
	return {
		...record,
		reducers: { ...record.reducers, states: { ...states, [MEMORY_TRANSCRIPT]: { ...state, items } } },
	};
}

class CompactionVerifier {
	readonly failures: ReplayFailure[] = [];
	readonly #input: ReplayCompactionVerification;

	constructor(input: ReplayCompactionVerification) {
		this.#input = input;
	}

	fail(code: string, event?: ReplayEvent, file?: string): void {
		this.failures.push({
			code,
			stop: this.#input.stop.k,
			...(event && { way: event.way, operation: event.operation, eventOrder: event.order }),
			...(file && this.confined(file) && { path: file }),
		});
	}

	confined(file: string): boolean {
		const relative = path.relative(path.resolve(this.#input.runDir), path.resolve(file));
		return (
			path.isAbsolute(file) &&
			relative !== "" &&
			relative !== ".." &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative)
		);
	}

	bytes(run: ReplayCompactionRun, file: string | undefined, event: ReplayEvent): Uint8Array | undefined {
		if (!file) {
			this.fail("compaction-snapshot-missing", event);
			return undefined;
		}
		if (!this.confined(file)) {
			this.fail("compaction-snapshot-unconfined", event);
			return undefined;
		}
		const bytes = run.snapshots.get(file);
		if (!bytes) this.fail("compaction-snapshot-missing", event, file);
		return bytes;
	}

	json(run: ReplayCompactionRun, file: string | undefined, event: ReplayEvent): unknown {
		const bytes = this.bytes(run, file, event);
		if (!bytes) return undefined;
		try {
			return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		} catch {
			this.fail("compaction-snapshot-invalid", event, file);
			return undefined;
		}
	}

	descends(run: ReplayCompactionRun, operation: number, ancestor: number): boolean {
		const seen = new Set<number>();
		while (!seen.has(operation)) {
			if (operation === ancestor) return true;
			seen.add(operation);
			const event = run.events.find(event => event.operation === operation && event.parentOperation !== undefined);
			if (event?.parentOperation === undefined) return false;
			operation = event.parentOperation;
		}
		return false;
	}

	decoded(record: ResumeRecord, event: ReplayEvent): unknown {
		if (!record.ids) {
			this.fail("compaction-record-id-set-missing", event);
			return undefined;
		}
		if (record.ids.count !== record.entryCount) {
			this.fail("compaction-record-id-set-count", event);
			return undefined;
		}
		try {
			return decodedCompactionRecord(record);
		} catch {
			this.fail("compaction-record-decode-failed", event);
			return undefined;
		}
	}

	observe(run: ReplayCompactionRun, way: ReplayWay): ObservedCompaction | undefined {
		let order = -1;
		const process = run.events[0]?.process;
		for (const event of run.events) {
			if (!Number.isSafeInteger(event.order) || event.order <= order) this.fail("compaction-event-order", event);
			if (event.stop !== this.#input.stop.k || event.way !== way || event.process !== process)
				this.fail("compaction-event-identity", event);
			order = event.order;
		}
		const thresholds = run.events.filter(
			(event): event is CompactionEvent => event.kind === "compaction" && event.point === "threshold",
		);
		const writes = run.events.filter(
			(event): event is CompactionEvent => event.kind === "compaction" && event.point === "written",
		);
		if (thresholds.length !== 1) this.fail("compaction-threshold-missing");
		if (writes.length !== 1) this.fail("compaction-written-count");
		const threshold = thresholds[0];
		const written = writes[0];
		const operations = run.events.filter(
			(event): event is OperationEvent =>
				event.kind === "operation" &&
				event.point === "begin" &&
				event.name === "SessionMaintenance.runAutoCompaction" &&
				event.reason === "threshold",
		);
		const operation = operations[0];
		if (operations.length !== 1) this.fail("compaction-auto-operation-missing");
		if (
			run.events.some(
				event =>
					event.kind === "operation" &&
					event.point === "begin" &&
					["AgentSession.compact", "SessionMaintenance.compact", "rpc.compact"].includes(event.name),
			)
		)
			this.fail("compaction-manual-substitute");
		if (!written) return undefined;
		const plan = this.#input.plan;
		if (threshold) {
			if (
				threshold.trigger !== "threshold" ||
				threshold.threshold !== plan.thresholdTokens ||
				threshold.grace !== plan.graceTokens
			)
				this.fail("compaction-threshold-mismatch", threshold);
			if (!Number.isFinite(threshold.usage) || threshold.usage! <= plan.thresholdTokens + plan.graceTokens)
				this.fail("compaction-usage-not-beyond-grace", threshold);
			const assistantWrite = run.events.find(event => {
				if (
					event.kind !== "write" ||
					event.point !== "entry" ||
					event.entryType !== "message" ||
					event.phase !== "turn" ||
					event.order >= written.order
				)
					return false;
				// A store that batches writes (PostgreSQL) makes the turn's entries durable after the threshold check
				// that follows the turn; the append that queued the write (the write event's operation) ended before it.
				const appendedBefore =
					event.order < threshold.order ||
					run.events.some(
						other =>
							other.kind === "operation" &&
							other.point === "end" &&
							other.operation === event.operation &&
							other.name === "SessionManager.appendMessage" &&
							other.order < threshold.order,
					);
				if (!appendedBefore) return false;
				const entry = this.json(run, event.entryFile, event);
				if (
					!isRecord(entry) ||
					!isRecord(entry.message) ||
					entry.message.role !== "assistant" ||
					!isRecord(entry.message.usage)
				)
					return false;
				const message = entry.message;
				if (
					message.stopReason !== "stop" ||
					message.model !== plan.model.id ||
					message.provider !== plan.model.provider ||
					message.api !== plan.model.api
				)
					return false;
				const usage = (message as unknown as AssistantMessage).usage;
				return (
					usage.input === plan.usage.input &&
					usage.output === plan.usage.output &&
					usage.cacheRead === plan.usage.cacheRead &&
					usage.cacheWrite === plan.usage.cacheWrite &&
					calculateContextTokens(usage) > plan.thresholdTokens + plan.graceTokens
				);
			});
			if (!assistantWrite) this.fail("compaction-after-turn-unproved", threshold);
		}
		const sequence = ["begin", "written", "end"] as const;
		let previous = threshold?.order ?? -1;
		for (const point of sequence) {
			const events = run.events.filter(
				(event): event is CompactionEvent => event.kind === "compaction" && event.point === point,
			);
			const event = events[0];
			if (
				events.length !== 1 ||
				!event ||
				event.order <= previous ||
				!operation ||
				!this.descends(run, event.operation, operation.operation)
			)
				this.fail("compaction-lifecycle-unproved", event ?? written);
			if (event) previous = event.order;
		}
		if (
			operation &&
			threshold &&
			(!this.descends(run, threshold.operation, operation.operation) || threshold.order <= operation.order)
		)
			this.fail("compaction-lifecycle-unproved", threshold);
		if (
			operation &&
			!run.events.some(
				event =>
					event.kind === "operation" &&
					event.point === "end" &&
					event.operation === operation.operation &&
					event.name === operation.name &&
					event.reason === "threshold" &&
					event.order > previous,
			)
		)
			this.fail("compaction-lifecycle-unproved", written);
		for (const event of run.events)
			if (event.kind === "compaction" && (event.method !== plan.method || event.trigger !== "threshold"))
				this.fail("compaction-method-mismatch", event);
		const actualModel = this.json(run, written.modelFile, written);
		const actualSettings = this.json(run, written.settingsFile, written);
		// The child reads the model from the replay's models.yml, whose loader also keeps the presented compat and prompt cache as their spec copies.
		const presented = { ...plan.model, compatConfig: plan.model.compat, promptCacheConfig: plan.model.promptCache };
		if (!Bun.deepEquals(actualModel, JSON.parse(JSON.stringify(presented))))
			this.fail("compaction-model-mismatch", written);
		if (
			!Bun.deepEquals(
				actualSettings,
				JSON.parse(JSON.stringify(resolveModelCompactionSettings(this.#input.settings, plan.model))),
			)
		)
			this.fail("compaction-settings-mismatch", written);
		if (written.buildAt === undefined || !Number.isSafeInteger(written.buildAt))
			this.fail("compaction-build-clock-missing", written);
		const entryBytes = this.bytes(run, written.entryFile, written);
		const recordBytes = this.bytes(run, written.recordFile, written);
		const rawEntry = this.json(run, written.entryFile, written);
		const rawRecord = this.json(run, written.recordFile, written);
		if (
			!isRecord(rawEntry) ||
			rawEntry.type !== "compaction" ||
			typeof rawEntry.id !== "string" ||
			typeof rawEntry.firstKeptEntryId !== "string" ||
			typeof rawEntry.summary !== "string"
		) {
			this.fail("compaction-entry-invalid", written);
			return undefined;
		}
		const entry = rawEntry as unknown as CompactionEntry;
		const record = validatedResumeRecord(rawRecord, undefined, { deferDeclarations: true });
		if (!isRecord(rawRecord) || !rawRecord.ids) this.fail("compaction-record-id-set-missing", written);
		if (!record) this.fail("compaction-record-invalid", written);
		if (!Bun.deepEquals(rawEntry.resume, rawRecord)) this.fail("compaction-entry-record-mismatch", written);
		if (
			entry.resumeLeftOut !== undefined ||
			Buffer.byteLength(stringifyDeepJson(rawRecord) ?? "", "utf8") > RESUME_RECORD_MAX_BYTES
		)
			this.fail("compaction-record-not-whole", written);
		if (entry.method !== plan.method) this.fail("compaction-method-mismatch", written);
		if (record && record.builtAt !== written.buildAt) this.fail("compaction-record-build-clock-mismatch", written);
		const durable = run.events.find(
			event =>
				event.kind === "write" &&
				event.point === "entry" &&
				event.entryType === "compaction" &&
				event.entryId === entry.id &&
				event.entryFile === written.entryFile &&
				event.order <= written.order &&
				(!threshold || event.order > threshold.order),
		);
		if (!durable) this.fail("compaction-durable-write-missing", written);
		if (!operation || !record || !entryBytes || !recordBytes) return undefined;
		return { run, way, written, operation, entry, record, entryBytes, recordBytes };
	}

	exception(observed: ObservedCompaction, load?: LoadEvent | StorageEvent): boolean {
		const { run, written, operation } = observed;
		if (!written.exception) return false;
		const evidence = this.json(run, written.exceptionEvidenceFile, written);
		if (!isRecord(evidence) || evidence.operation !== operation.operation) return false;
		if (load && (load.kind === "load" ? evidence.loadId !== load.loadId : evidence.readId !== load.readId))
			return false;
		const namedOperation = (id: unknown, names: readonly string[]) =>
			run.events.find(
				(event): event is OperationEvent =>
					event.kind === "operation" &&
					event.point === "begin" &&
					event.operation === id &&
					names.includes(event.name) &&
					this.descends(run, event.operation, operation.operation),
			);
		switch (written.exception) {
			case "unreadable-native": {
				const previous = this.json(
					run,
					typeof evidence.previousCompactionFile === "string" ? evidence.previousCompactionFile : undefined,
					written,
				);
				if (
					!isRecord(previous) ||
					previous.id !== this.#input.stop.compactionId ||
					previous.type !== "compaction" ||
					!isRecord(previous.preserveData)
				)
					return false;
				const settings = resolveMethodSettings(
					resolveModelCompactionSettings(this.#input.settings, this.#input.plan.model),
					this.#input.plan.method,
				);
				return (
					(!load || load.reason === "prepare a compaction that starts before the cut") &&
					!!(
						getCompactionV2PreserveData(previous.preserveData) ||
						getPreservedOpenAiRemoteCompactionData(previous.preserveData)
					) &&
					!remotePreserveReusable(previous.preserveData, this.#input.plan.model, settings)
				);
			}
			case "before-compact-handler": {
				const handler = namedOperation(evidence.handlerOperation, ["session_before_compact"]);
				return (
					!!handler &&
					(!load ||
						(load.reason === "give session_before_compact handlers the whole branch" &&
							(this.descends(run, load.operation, handler.operation) || load.operation === operation.operation)))
				);
			}
			case "reducer-refusal": {
				const thrown = run.events.find(
					(event): event is ThrowEvent =>
						event.kind === "throw" &&
						event.errorId === evidence.refusalErrorId &&
						event.reducer !== undefined &&
						this.descends(run, event.operation, operation.operation),
				);
				return (
					!!thrown &&
					(!load || load.causeErrorId === evidence.refusalErrorId) &&
					run.events.some(
						event =>
							event.kind === "operation" &&
							event.point === "error" &&
							event.name === "buildResumeRecordCandidate" &&
							event.errorId === evidence.refusalErrorId &&
							event.reducer === thrown.reducer &&
							this.descends(run, event.operation, operation.operation),
					)
				);
			}
			case "shake-rewrite":
				return (
					(!load || load.reason === "shake the whole branch") &&
					!!namedOperation(evidence.rewriteOperation, ["shake"])
				);
			case "dead-end-rewrite": {
				const rewrite = namedOperation(evidence.rewriteOperation, ["shake", "dropImages"]);
				return (
					!!rewrite &&
					rewrite.reason === "dead-end" &&
					(!load ||
						(load.reason === "shake the whole branch" && rewrite.name === "shake") ||
						(load.reason === "drop images from the whole branch" && rewrite.name === "dropImages"))
				);
			}
			case "native-replay-through": {
				const previous = this.json(
					run,
					typeof evidence.previousCompactionFile === "string" ? evidence.previousCompactionFile : undefined,
					written,
				);
				const first = this.json(
					run,
					typeof evidence.firstHeldEntryFile === "string" ? evidence.firstHeldEntryFile : undefined,
					written,
				);
				return (
					(!load || load.reason === "prepare a compaction that starts before the cut") &&
					isRecord(previous) &&
					previous.type === "compaction" &&
					previous.id === this.#input.stop.compactionId &&
					isRecord(previous.preserveData) &&
					!!(
						getCompactionV2PreserveData(previous.preserveData) ||
						getPreservedOpenAiRemoteCompactionData(previous.preserveData) ||
						getAnthropicCompactionPayload(previous.preserveData)
					) &&
					isRecord(first) &&
					first.id === this.#input.stop.cut.id &&
					typeof previous.providerReplayThroughEntryId === "string" &&
					previous.providerReplayThroughEntryId === first.parentId
				);
			}
		}
	}

	reads(observed: ObservedCompaction): void {
		const { run, written, operation } = observed;
		const maintenance = run.events.filter(event => this.descends(run, event.operation, operation.operation));
		for (const event of run.events) {
			if (
				event.phase === "compaction" &&
				["load", "storage", "database", "open"].includes(event.kind) &&
				!this.descends(run, event.operation, operation.operation)
			)
				this.fail("compaction-read-unattributed", event);
			if (event.kind === "open" && event.path === "full" && this.descends(run, event.operation, operation.operation))
				this.fail("compaction-unapproved-whole-read", event);
		}
		const loads = maintenance.filter(
			(event): event is LoadEvent => event.kind === "load" && (event.point === "begin" || event.point === "join"),
		);
		const approved: LoadEvent[] = [];
		for (const load of loads) {
			if (this.exception(observed, load)) approved.push(load);
			else this.fail("compaction-unapproved-load", load);
		}
		if (written.exception && !this.exception(observed)) this.fail("compaction-exception-unproved", written);
		const approvedRead = maintenance.some(
			(event): boolean => event.kind === "storage" && event.point === "begin" && this.exception(observed, event),
		);
		if (written.exception && written.exception !== "native-replay-through" && approved.length === 0 && !approvedRead)
			this.fail("compaction-exception-unproved", written);
		const accounting = this.#input.accounting;
		if (accounting.stop !== this.#input.stop.k || accounting.failures.length)
			this.fail("compaction-accounting-failed", written);
		const readIds = new Set<number>();
		for (const event of maintenance) {
			if (event.kind === "storage") readIds.add(event.readId);
			if (
				event.kind === "database" &&
				event.source !== "metadata" &&
				(event.point === "row" || (event.point === "statement" && event.path !== null))
			) {
				if (event.readId === undefined) this.fail("compaction-read-unclassified", event);
				else readIds.add(event.readId);
			}
		}
		for (const readId of readIds) {
			const classifications = accounting.reads.filter(read => read.readId === readId);
			if (classifications.length !== 1) {
				this.fail("compaction-read-unclassified", written);
				continue;
			}
			const read = classifications[0]!;
			const begin = maintenance.find(
				(event): event is StorageEvent =>
					event.kind === "storage" && event.point === "begin" && event.readId === readId,
			);
			if (!begin || begin.operation !== read.operation) {
				this.fail("compaction-read-unclassified", written);
				continue;
			}
			const allowedException =
				approved.some(load => this.descends(run, read.operation, load.operation)) ||
				this.exception(observed, begin);
			if (read.whole && !allowedException) this.fail("compaction-unapproved-whole-read", written);
			else if (!read.allowed && !allowedException) this.fail("compaction-read-not-permitted", written);
		}
	}

	fullFold(partial: ObservedCompaction, full: ObservedCompaction): void {
		const { run, written, operation, record } = full;
		if (!run.events.some(event => event.kind === "open" && event.path === "full" && event.order < operation.order))
			this.fail("compaction-full-reference-not-full", written);
		if (
			partial.written.fullFoldRecordFile !== written.recordFile ||
			written.fullFoldRecordFile !== written.recordFile
		)
			this.fail("compaction-full-fold-reference-mismatch", written);
		const partialOracle = this.bytes(partial.run, partial.written.fullFoldRecordFile, partial.written);
		if (partialOracle && !Bun.deepEquals(partialOracle, full.recordBytes))
			this.fail("compaction-full-fold-reference-mismatch", partial.written);
		const builds = run.events.filter(
			(event): event is OperationEvent =>
				event.kind === "operation" &&
				event.point === "end" &&
				event.name === "buildResumeRecordCandidate" &&
				event.reason === "full-fold" &&
				this.descends(run, event.operation, operation.operation),
		);
		if (builds.length !== 1 || !builds[0]) {
			this.fail("compaction-full-fold-provenance-missing", written);
			return;
		}
		const provenance = this.json(run, builds[0].snapshotFile, builds[0]);
		if (
			!isRecord(provenance) ||
			provenance.recordFile !== written.recordFile ||
			provenance.holdsEveryEntry !== true ||
			provenance.baseRecordId !== null ||
			provenance.buildAt !== written.buildAt ||
			provenance.buildAt !== partial.written.buildAt ||
			!Number.isSafeInteger(provenance.inputEntryCount) ||
			typeof provenance.sourceSha256 !== "string" ||
			!/^[0-9a-f]{64}$/.test(provenance.sourceSha256)
		) {
			this.fail("compaction-full-fold-provenance-invalid", builds[0]);
			return;
		}
		const source = this.bytes(
			run,
			typeof provenance.sourceFile === "string" ? provenance.sourceFile : undefined,
			builds[0],
		);
		if (!source) return;
		if (new Bun.CryptoHasher("sha256").update(source).digest("hex") !== provenance.sourceSha256)
			this.fail("compaction-full-fold-source-digest", builds[0]);
		let count = 0;
		let cut = -1;
		let start = 0;
		const decoder = new TextDecoder("utf-8", { fatal: true });
		try {
			for (let index = 0; index <= source.length; index++) {
				if (index < source.length && source[index] !== 10) continue;
				if (index === start && index === source.length) break;
				const entry: unknown = JSON.parse(decoder.decode(source.subarray(start, index)));
				start = index + 1;
				if (
					!isRecord(entry) ||
					typeof entry.id !== "string" ||
					typeof entry.type !== "string" ||
					entry.type === "session"
				)
					throw new Error("invalid-source-entry");
				if (entry.type === "compaction" && (entry.resume !== undefined || entry.resumeLeftOut !== undefined))
					this.fail("compaction-full-fold-source-has-record", builds[0]);
				if (entry.id === record.cutEntryId) {
					if (cut !== -1) throw new Error("duplicate-source-cut");
					cut = count;
				}
				count++;
			}
		} catch {
			this.fail("compaction-full-fold-source-invalid", builds[0]);
			return;
		}
		if (record.cutEntryId === full.entry.id && cut === -1) cut = count;
		if (count !== provenance.inputEntryCount || cut !== record.entryCount)
			this.fail("compaction-full-fold-source-count", builds[0]);
	}

	report(code: string, pointers: readonly string[], digest: string, event: ReplayEvent): void {
		for (const pointer of pointers.length > 0 ? pointers : ["/"]) {
			this.failures.push({
				code,
				stop: this.#input.stop.k,
				way: event.way,
				operation: event.operation,
				eventOrder: event.order,
				path: pointer,
				digest,
			});
		}
	}

	compare(partial: ObservedCompaction, full: ObservedCompaction): void {
		const decoder = new TextDecoder();
		const entryWithoutProofs = (entry: unknown): unknown =>
			isRecord(entry) && entry.resume !== undefined
				? { ...entry, resume: withoutMemoryProofs(entry.resume) }
				: entry;
		for (const [code, left, right, schema, normalized] of [
			["compaction-entry-bytes-mismatch", partial.entryBytes, full.entryBytes, ENTRY_POINTERS, entryWithoutProofs],
			[
				"compaction-record-bytes-mismatch",
				partial.recordBytes,
				full.recordBytes,
				RECORD_POINTERS,
				withoutMemoryProofs,
			],
		] as const) {
			if (Buffer.compare(left, right) === 0) continue;
			const chained = normalized(JSON.parse(decoder.decode(left)));
			const folded = normalized(JSON.parse(decoder.decode(right)));
			if (JSON.stringify(chained) === JSON.stringify(folded)) continue;
			const pointers = schemaPointers(chained, folded, schema, "");
			this.report(code, pointers, sha256(`${sha256(left)}:${sha256(right)}`), partial.written);
		}
		const chained = this.decoded(partial.record, partial.written);
		const folded = this.decoded(full.record, full.written);
		if (chained === undefined || folded === undefined) return;
		const pointers = schemaPointers(withoutMemoryProofs(chained), withoutMemoryProofs(folded), RECORD_POINTERS, "");
		if (pointers.length > 0) {
			this.report(
				"compaction-record-full-fold-mismatch",
				pointers,
				sha256(`${sha256(JSON.stringify(chained))}:${sha256(JSON.stringify(folded))}`),
				partial.written,
			);
		}
	}

	/**
	 * Each memory transcript item's `proof` against the sum of line terms over `lines` from the item's line to the
	 * line its state's `proofEnd` names, which must be the line of the record's cut. `code` names the bytes `lines`
	 * reads; an item without a proof, or one whose line is no line of those bytes, fails as a mismatch.
	 */
	proofs(observed: ObservedCompaction, code: string, lines: (from: number) => Iterable<StoredLine>): void {
		const { record, written } = observed;
		if (!Object.hasOwn(record.reducers.states, MEMORY_TRANSCRIPT)) return;
		let state: unknown;
		try {
			state = decodeReducerState(record.reducers, MEMORY_TRANSCRIPT);
		} catch {
			// `compare` reports a record whose state does not decode.
			return;
		}
		if (!isRecord(state) || !isRecord(state.items)) {
			this.fail("compaction-proof-state-invalid", written);
			return;
		}
		const items: [string, number, unknown][] = [];
		for (const [id, item] of Object.entries(state.items)) {
			const line = isRecord(item) && isRecord(item.line) ? item.line.start : undefined;
			if (!Number.isSafeInteger(line)) {
				this.fail("compaction-proof-state-invalid", written);
				return;
			}
			items.push([id, line as number, isRecord(item) ? item.proof : undefined]);
		}
		if (items.length === 0) return;
		const end = state.proofEnd;
		if (typeof end !== "number" || !Number.isSafeInteger(end)) {
			this.fail("compaction-proof-end-not-cut", written);
			return;
		}
		const starts = new Set(items.map(([, start]) => start));
		const before = new Map<number, number>();
		let total = 0;
		let cutId: unknown;
		try {
			for (const { start, line } of lines(Math.min(...starts))) {
				if (start >= end) {
					if (start === end) cutId = (JSON.parse(new TextDecoder().decode(line)) as { id?: unknown }).id;
					break;
				}
				if (starts.has(start)) before.set(start, total);
				total = (total + proofTerm(start, line)) % PROOF_MODULUS;
			}
		} catch {
			this.fail("compaction-proof-bytes-unreadable", written);
			return;
		}
		if (cutId !== record.cutEntryId) this.fail("compaction-proof-end-not-cut", written);
		for (const [id, start, proof] of items) {
			const sum = before.get(start);
			const recomputed = sum === undefined ? undefined : (total - sum + PROOF_MODULUS) % PROOF_MODULUS;
			if (recomputed !== undefined && proof === recomputed) continue;
			this.report(
				code,
				[`/reducers/states/${MEMORY_TRANSCRIPT}/items/sha256:${sha256(id)}/proof`],
				sha256(`${recomputed}:${String(proof)}`),
				written,
			);
		}
	}
}

export function verifyCompaction(input: ReplayCompactionVerification): ReplayCompactionProof {
	const verifier = new CompactionVerifier(input);
	let expected: ReplayCompactionPlan | undefined;
	try {
		expected = compactionPlan({
			model: { ...input.stop.model, baseUrl: REPLAY_MODEL_BASE_URL },
			settings: input.settings,
			settingsFile: input.plan.settingsFile,
			method: input.plan.method,
			contextWindow: input.plan.contextWindow,
		});
	} catch {
		verifier.fail("compaction-plan-invalid");
	}
	if (expected && !Bun.deepEquals(expected, input.plan)) verifier.fail("compaction-plan-mismatch");
	const partial = verifier.observe(input.partial, "partial");
	const full = verifier.observe(input.full, "full");
	if (partial) verifier.reads(partial);
	for (const observed of [partial, full])
		if (observed)
			verifier.proofs(observed, "compaction-proof-recompute-mismatch", from =>
				fileLines(input[observed.way].storedFile, from),
			);
	if (partial) verifier.proofs(partial, "compaction-proof-export-mismatch", from => exportLines(input, from));
	if (partial && full) {
		verifier.fullFold(partial, full);
		verifier.compare(partial, full);
	}
	return {
		stop: input.stop.k,
		failures: verifier.failures,
		entryFile: partial?.written.entryFile ?? null,
		recordFile: partial?.written.recordFile ?? null,
		entryDigest: partial ? new Bun.CryptoHasher("sha256").update(partial.entryBytes).digest("hex") : null,
		recordDigest: partial ? new Bun.CryptoHasher("sha256").update(partial.recordBytes).digest("hex") : null,
	};
}
