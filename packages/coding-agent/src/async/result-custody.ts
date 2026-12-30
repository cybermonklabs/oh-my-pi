import { isMainThread } from "node:worker_threads";
import { errorText, logger } from "@oh-my-pi/pi-utils";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import type { StructuredSubagentOutput } from "@oh-my-pi/pi-tui/tools/task";
import type { AsyncJobDetails, AsyncJobType } from "./job-manager";

export type JobIncarnation = string & { readonly __jobIncarnation: unique symbol };
export type ResultId = string & { readonly __resultId: unique symbol };

export interface ResultIdentity {
	readonly jobIncarnation: JobIncarnation;
	readonly resultId: ResultId;
}

export type ConversationAuthorityKey =
	| {
			readonly kind: "persistent";
			readonly journalPath: string;
			readonly sessionId: string;
			readonly resetEntryId: string | null;
	  }
	| { readonly kind: "memory"; readonly memoryId: string; readonly resetEntryId: string | null };

export type ConversationWitness =
	| { readonly kind: "entry"; readonly entryId: string }
	| { readonly kind: "header" }
	| { readonly kind: "live" };

export interface ResultOwnerIdentity {
	readonly rootToken: string;
	readonly agentId: string;
	readonly generation: number;
	readonly conversation: ConversationAuthorityKey;
}

export interface ResultOwnerBinding {
	readonly owner: ResultOwnerIdentity;
	readonly witness?: ConversationWitness;
	/** Attachment that authorized the launch, when the owner was live at capture. */
	readonly attachmentId?: string;
}

export interface AttemptReceipt extends ResultIdentity {
	readonly attemptId: string;
	readonly attachmentId: string;
}

export interface EvalClaimRun {
	readonly agentId: string;
	readonly durableRunId: string;
	readonly handedAt?: number;
	readonly aborted?: true;
	readonly workerLost?: true;
}

export interface ClaimToken extends AttemptReceipt {
	readonly receiver: string;
	readonly destination: ConversationAuthorityKey;
}

export interface ClaimedResult {
	readonly token: ClaimToken;
	readonly payload: ResultPayload;
}

export type ResultDeliveryOutcome =
	| { readonly kind: "adopted" }
	| { readonly kind: "declined"; readonly reason: string }
	| { readonly kind: "failed"; readonly error: unknown };

export interface ResultPayload {
	readonly text: string;
	readonly type: AsyncJobType;
	readonly status: "completed" | "failed";
	readonly startTime: number;
	readonly endTime: number;
	readonly label: string;
	readonly intent?: string;
	readonly agentId?: string;
	readonly agentOutputPublished?: boolean;
	readonly structured?: StructuredSubagentOutput;
	readonly latestDetails?: AsyncJobDetails;
	readonly command?: string;
	readonly durableRunId?: string;
	readonly lostBytes?: number;
}

export type ResultEnd = "delivered" | "withdrawn" | "over-cap" | "scope-closed";

export type ResultCustodyState =
	| { readonly kind: "scheduled" }
	| { readonly kind: "held" }
	| { readonly kind: "offered"; readonly receipt: AttemptReceipt }
	| { readonly kind: "adopted"; readonly claim: ClaimToken; readonly markerEntryId?: string }
	| { readonly kind: "ended"; readonly reason: ResultEnd };

export interface ResultCustodyRecord extends ResultIdentity {
	readonly jobId: string;
	readonly origin: ResultOwnerBinding;
	binding: ResultOwnerBinding;
	readonly payload: Uint8Array;
	state: ResultCustodyState;
	attempts: number;
	nextAttemptAt: number;
}

/** Evidence captured from the confirmed branch of the attachment's conversation. */
export interface ResultWitnessProof {
	readonly entryIds: readonly string[];
	readonly header: boolean;
}

export type ResultWitnessReader = () => Promise<ResultWitnessProof | undefined>;

/** A worker's link can close while its thread can still publish a foreground result. */
export type ResultDetachReason = "worker-lost";

export interface PendingResultTransfer {
	readonly transferId: string;
	readonly source: ResultOwnerBinding;
	readonly target: ResultOwnerBinding;
}

export interface PendingResultMarker {
	readonly claim: ClaimToken;
	readonly markerEntryId: string;
	readonly writerFenced: boolean;
}

export interface ManagedResultRecord extends ResultCustodyRecord {
	readonly ownerId?: string;
}

interface Attachment {
	id: string;
	scope: string;
	binding: ResultOwnerBinding;
	deliver: (
		record: ManagedResultRecord,
		receipt: AttemptReceipt,
	) => ResultDeliveryOutcome | Promise<ResultDeliveryOutcome>;
	proof?: { entryIds: ReadonlySet<string>; header: boolean };
	readProof?: ResultWitnessReader;
	readingProof?: boolean;
}

interface Entry extends ManagedResultRecord {
	readonly scope: string;
	captureAttachmentId?: string;
	readonly watches: Map<string, number>;
	ready?: Attachment;
	hasOffered?: boolean;
	supersededOffer?: boolean;
	foregroundClaim?: boolean;
	aggregate?: ResultIdentity;
	markerWriterFenced?: boolean;
}

export interface PreparedAggregateResult {
	readonly bytes: Uint8Array;
	readonly included: readonly ClaimToken[];
}

export interface AggregateResultAdmission {
	readonly watches: Iterable<ResultIdentity>;
	readonly prepared?: PreparedAggregateResult;
}

export interface ResultCustodyLimits {
	resultBytes: number;
	count: number;
	bytes: number;
}

const RETRY_BASE_MS = 500;
const RETRY_JITTER_MS = 200;
const RETRY_MAX_MS = 30_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const emptyPayload = new Uint8Array();

export function newResultIdentity(): ResultIdentity {
	return { jobIncarnation: crypto.randomUUID() as JobIncarnation, resultId: crypto.randomUUID() as ResultId };
}

export function sameConversation(a: ConversationAuthorityKey, b: ConversationAuthorityKey): boolean {
	return a.kind === "memory"
		? b.kind === "memory" && a.memoryId === b.memoryId && a.resetEntryId === b.resetEntryId
		: b.kind === "persistent" &&
				a.journalPath === b.journalPath &&
				a.sessionId === b.sessionId &&
				a.resetEntryId === b.resetEntryId;
}

function sameGeneration(a: ResultOwnerIdentity, b: ResultOwnerIdentity): boolean {
	return a.rootToken === b.rootToken && a.agentId === b.agentId && a.generation === b.generation;
}

export function sameResultOwner(a: ResultOwnerIdentity, b: ResultOwnerIdentity): boolean {
	return sameGeneration(a, b) && sameConversation(a.conversation, b.conversation);
}

function ownerKey(owner: ResultOwnerIdentity): string {
	const { rootToken, agentId, generation, conversation } = owner;
	return JSON.stringify([
		rootToken,
		agentId,
		generation,
		conversation.kind,
		...(conversation.kind === "memory"
			? [conversation.memoryId]
			: [conversation.journalPath, conversation.sessionId]),
		conversation.resetEntryId,
	]);
}

function copyBinding(binding: ResultOwnerBinding): ResultOwnerBinding {
	const { owner, witness, attachmentId } = binding;
	return {
		owner: { ...owner, conversation: { ...owner.conversation } },
		witness: witness && { ...witness },
		attachmentId,
	};
}

function sameReceipt(a: AttemptReceipt, b: AttemptReceipt): boolean {
	return (
		a.resultId === b.resultId &&
		a.jobIncarnation === b.jobIncarnation &&
		a.attemptId === b.attemptId &&
		a.attachmentId === b.attachmentId
	);
}

// Only read own enumerable data properties. In particular, neither accessors nor toJSON run.
function readField(value: unknown, key: string): unknown {
	try {
		if (typeof value !== "object" || value === null) return undefined;
		const field = Object.getOwnPropertyDescriptor(value, key);
		return field?.enumerable ? field.value : undefined;
	} catch {
		return undefined;
	}
}

function selectFields(value: unknown, fields: readonly string[]): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const selected: Record<string, unknown> = Object.create(null);
	for (const field of fields) {
		const data = readField(value, field);
		if (data !== undefined) selected[field] = data;
	}
	return selected;
}

function copyJson(value: unknown, ancestors: Set<object>, depth = 0): unknown {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	if (typeof value !== "object" || depth === 64 || ancestors.has(value)) return undefined;
	try {
		const prototype = Object.getPrototypeOf(value);
		const array = Array.isArray(value);
		if (!array && prototype !== null && prototype !== Object.prototype) return undefined;
		const copy: Record<string, unknown> | unknown[] = array ? [] : Object.create(null);
		ancestors.add(value);
		for (const key of Object.keys(value)) {
			if (array && !/^(0|[1-9][0-9]*)$/.test(key)) continue;
			if (array && Number(key) >= 0xffffffff) continue;
			const field = copyJson(readField(value, key), ancestors, depth + 1);
			if (array) {
				// Dense output prevents a sparse input index from allocating a huge JSON array.
				(copy as unknown[]).push(field);
			} else if (field !== undefined) {
				(copy as Record<string, unknown>)[key] = field;
			}
		}
		return copy;
	} catch {
		return undefined;
	} finally {
		ancestors.delete(value);
	}
}

function encodePayload(payload: ResultPayload): Uint8Array {
	return encoder.encode(JSON.stringify(payload));
}

export function decodeResultPayload(bytes: Uint8Array): ResultPayload {
	return JSON.parse(decoder.decode(bytes)) as ResultPayload;
}

function trimText(text: string, units: number): string {
	const last = text.charCodeAt(units - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? units - 1 : units);
}

function serializeResult(payload: ResultPayload, maxBytes: number): { bytes: Uint8Array; lostBytes?: number } {
	const suppliedDetails = payload.latestDetails;
	const details = copyJson(
		selectFields(suppliedDetails, ["meta", "images", "agentResults", "evalResult", "progress", "exitCode", "async"]),
		new Set(),
	) as ResultPayload["latestDetails"];
	const structured = copyJson(
		selectFields(payload.structured, ["source", "mode", "status", "data", "error"]),
		new Set(),
	) as ResultPayload["structured"];
	const full: ResultPayload = { ...payload, structured, latestDetails: details };
	const encoded = encodePayload(full);
	if (encoded.byteLength <= maxBytes) return { bytes: encoded };

	const truncation = details?.meta?.truncation;
	const artifactId = truncation?.artifactId;
	const preview: ResultPayload = {
		type: full.type,
		status: full.status,
		startTime: full.startTime,
		endTime: full.endTime,
		text: "",
		label: trimText(full.label, 256),
		intent: full.intent && trimText(full.intent, 256),
		agentId: full.agentId && trimText(full.agentId, 256),
		agentOutputPublished: full.agentOutputPublished,
		durableRunId: full.durableRunId,
		latestDetails: {
			agentResults: details?.agentResults,
			meta:
				typeof artifactId === "string" && artifactId.length <= 256 && truncation
					? {
							truncation: {
								direction: truncation.direction,
								truncatedBy: truncation.truncatedBy,
								totalLines: truncation.totalLines,
								totalBytes: truncation.totalBytes,
								outputLines: truncation.outputLines,
								outputBytes: truncation.outputBytes,
								artifactId,
							},
						}
					: undefined,
		},
	};
	const annotation = (lost: number) => `\n[Result truncated in custody; ${lost} serialized bytes omitted]`;
	let lower = 0;
	let upper = Math.min(full.text.length, maxBytes);
	let best: { bytes: Uint8Array; lostBytes: number } | undefined;
	while (lower <= upper) {
		const units = Math.floor((lower + upper) / 2);
		const text = trimText(full.text, units);
		const retained = encodePayload({ ...preview, text }).byteLength;
		const lostBytes = Math.max(0, encoded.byteLength - retained);
		const bounded = encodePayload({ ...preview, text: text + annotation(lostBytes), lostBytes });
		if (bounded.byteLength <= maxBytes) {
			best = { bytes: bounded, lostBytes };
			lower = units + 1;
		} else {
			upper = units - 1;
		}
	}
	const lostBytes = encoded.byteLength;
	const bytes = encodePayload({
		type: full.type,
		status: full.status,
		startTime: full.startTime,
		endTime: full.endTime,
		label: "",
		text: annotation(lostBytes),
		lostBytes,
	});
	return best ?? { bytes, lostBytes };
}

type Memberships = ReadonlyMap<ResultCustodyState["kind"], ReadonlySet<ResultId>>;

export function auditResultCustody(
	accepted: ReadonlySet<ResultId>,
	records: ReadonlyMap<ResultId, Pick<ResultCustodyRecord, "state">>,
	memberships: Memberships,
): string[] {
	const problems: string[] = [];
	if (accepted.size === 0) problems.push("No accepted ResultIds were enumerated");
	for (const id of new Set([
		...accepted,
		...records.keys(),
		...Array.from(memberships.values()).flatMap(ids => [...ids]),
	])) {
		const record = records.get(id);
		const indexed = Array.from(memberships)
			.filter(([, ids]) => ids.has(id))
			.map(([state]) => state);
		if (!accepted.has(id) || !record || indexed.length !== 1 || indexed[0] !== record.state.kind) {
			problems.push(
				`${id}: accepted=${accepted.has(id)}, record=${record?.state.kind ?? "missing"}, indexed=${indexed.join(",")}`,
			);
		}
	}
	return problems;
}

export function formatResultCustodyExit(records: Iterable<Pick<ResultCustodyRecord, "resultId" | "state">>): {
	heldAtExit: ResultId[];
	unresolvedAtExit: { resultId: ResultId; destination: ConversationAuthorityKey; markerEntryId: string }[];
} {
	const heldAtExit: ResultId[] = [];
	const unresolvedAtExit: { resultId: ResultId; destination: ConversationAuthorityKey; markerEntryId: string }[] = [];
	for (const { resultId, state } of records) {
		if (state.kind === "ended") continue;
		if (state.kind === "adopted" && state.markerEntryId !== undefined) {
			unresolvedAtExit.push({ resultId, destination: state.claim.destination, markerEntryId: state.markerEntryId });
		} else {
			heldAtExit.push(resultId);
		}
	}
	return { heldAtExit, unresolvedAtExit };
}

export class ResultCustody {
	static #global?: ResultCustody;

	static global(): ResultCustody {
		if (!isMainThread) throw new Error("Async result custody must be accessed through the main thread");
		if (!this.#global) {
			const holder = new ResultCustody();
			let reported = false;
			const reportExit = () => {
				if (reported) return;
				reported = true;
				const { heldAtExit, unresolvedAtExit } = formatResultCustodyExit(holder.#records.values());
				if (heldAtExit.length) logger.warn("Async results held-at-exit", { resultIds: heldAtExit });
				if (unresolvedAtExit.length) logger.warn("Async results unresolved-at-exit", { results: unresolvedAtExit });
				logger.flush();
			};
			postmortem.register("async-result-custody", reportExit, { exitOnly: true, afterOthers: true });
			process.once("exit", reportExit);
			this.#global = holder;
		}
		return this.#global;
	}

	readonly #records = new Map<ResultId, Entry>();
	readonly #ended = new Map<
		ResultId,
		{
			jobIncarnation: JobIncarnation;
			state: Extract<ResultCustodyState, { kind: "ended" }>;
			foregroundDelivered?: boolean;
		}
	>();
	readonly #accepted = new Set<ResultId>();
	readonly #memberships = new Map<ResultCustodyState["kind"], Set<ResultId>>([
		["scheduled", new Set()],
		["held", new Set()],
		["offered", new Set()],
		["adopted", new Set()],
		["ended", new Set()],
	]);
	readonly #attachments = new Map<string, Attachment>();
	readonly #frozen = new Map<string, number>();
	readonly #pendingTransfers = new Map<string, PendingResultTransfer>();
	readonly #transferred = new Map<string, ResultOwnerBinding>();
	readonly #witnesses = new Map<string, ConversationWitness>();
	readonly #listeners = new Set<(record: ManagedResultRecord, deliveryOwner: ResultOwnerIdentity) => void>();
	readonly #preAcceptanceWatches = new Map<ResultId, { identity: ResultIdentity; scopes: Map<string, number> }>();
	#timer?: NodeJS.Timeout;
	#waking = false;
	#closed = false;
	#bytes = 0;
	#wakeup = Promise.withResolvers<void>();

	constructor(
		readonly limits: ResultCustodyLimits = {
			// A bounded sample found 18 results in 64 file journals: 6,481 bytes at p90 and 10,079 max.
			// 256 KiB allows larger inline metadata. 2,048 results at p90 need about 12.7 MiB of the 32 MiB budget.
			resultBytes: 256 * 1024,
			count: 2048,
			bytes: 32 * 1024 * 1024,
		},
	) {}

	audit(): string[] {
		return auditResultCustody(
			this.#accepted,
			new Map<ResultId, Pick<ResultCustodyRecord, "state">>([...this.#records, ...this.#ended]),
			this.#memberships,
		);
	}

	get changed(): Promise<void> {
		return this.#wakeup.promise;
	}

	subscribe(listener: (record: ManagedResultRecord, deliveryOwner: ResultOwnerIdentity) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	prepareAggregate(
		identity: ResultIdentity,
		payload: ResultPayload,
		included: readonly ClaimToken[],
	): PreparedAggregateResult | undefined {
		if (!this.#includedMembers(identity, included)) return undefined;
		const { bytes } = serializeResult(payload, Infinity);
		if (bytes.byteLength > this.limits.resultBytes) return undefined;
		return { bytes, included: structuredClone(included) };
	}

	accept(
		scope: string,
		identity: ResultIdentity,
		jobId: string,
		ownerId: string | undefined,
		origin: ResultOwnerBinding,
		payload: ResultPayload,
		withdrawn: boolean,
		captureAttachmentId?: string,
		aggregate?: AggregateResultAdmission,
	): void {
		if (this.#accepted.has(identity.resultId)) return;
		const end = withdrawn ? "withdrawn" : this.#closed ? "scope-closed" : undefined;
		const prepared = end === undefined ? aggregate?.prepared : undefined;
		const { bytes, lostBytes } =
			end || prepared
				? { bytes: prepared?.bytes ?? emptyPayload }
				: serializeResult(payload, this.limits.resultBytes);
		if (lostBytes) {
			logger.warn("Async result exceeded custody payload bound", { resultId: identity.resultId, lostBytes });
		}
		const captured = copyBinding(origin);
		const entry: Entry = {
			resultId: identity.resultId,
			jobIncarnation: identity.jobIncarnation,
			jobId,
			ownerId,
			scope,
			origin: captured,
			binding: this.#resolveBinding(captured),
			payload: bytes,
			state: { kind: "held" },
			attempts: 0,
			nextAttemptAt: Date.now(),
			captureAttachmentId,
			watches: this.#preAcceptanceWatches.get(identity.resultId)?.scopes ?? new Map(),
		};
		if (aggregate) {
			this.#admitAggregate(entry, aggregate.watches, prepared, end);
			return;
		}
		this.#acceptEntry(entry, end);
		if (end) this.#notify(entry);
		this.#enforceBounds();
		this.#wake();
	}

	#acceptEntry(entry: Entry, end?: ResultEnd): void {
		this.#preAcceptanceWatches.delete(entry.resultId);
		this.#accepted.add(entry.resultId);
		if (end) {
			this.#end(entry, end, false);
			return;
		}
		this.#records.set(entry.resultId, entry);
		this.#memberships.get("held")?.add(entry.resultId);
		this.#bytes += entry.payload.byteLength;
		this.#refresh(entry);
	}

	#includedMembers(aggregate: ResultIdentity, tokens: readonly ClaimToken[]): Set<Entry> | undefined {
		const included = new Set<Entry>();
		for (const token of tokens) {
			const member = this.#claimed(token);
			if (
				member?.aggregate?.resultId !== aggregate.resultId ||
				member.aggregate.jobIncarnation !== aggregate.jobIncarnation
			)
				return undefined;
			included.add(member);
		}
		return included;
	}

	#admitAggregate(
		entry: Entry,
		watches: Iterable<ResultIdentity>,
		prepared: PreparedAggregateResult | undefined,
		end: ResultEnd | undefined,
	): void {
		const included = this.#includedMembers(entry, prepared?.included ?? []);
		if (!included) {
			end = "withdrawn";
			logger.warn("Async aggregate result lost a member claim", { resultId: entry.resultId, jobId: entry.jobId });
		}
		const evictions = end ? [] : this.#projectAggregateEvictions(entry, included ?? new Set<Entry>());
		if (evictions.includes(entry)) {
			end = "over-cap";
			logger.warn("Async aggregate result exceeded custody capacity", {
				resultId: entry.resultId,
				jobId: entry.jobId,
			});
		}

		const changed: Entry[] = [];
		for (const memberIdentity of watches) {
			const member = this.#exact(memberIdentity);
			if (
				member?.aggregate?.resultId === entry.resultId &&
				member.aggregate.jobIncarnation === entry.jobIncarnation
			) {
				if (!end && included?.has(member)) this.#end(member, "delivered", false);
				else this.#queueForRetry(member);
				changed.push(member);
			}
			this.unwatch(entry.scope, memberIdentity);
		}
		this.#acceptEntry(entry, end);
		if (end) {
			changed.push(entry);
		} else {
			for (const evicted of evictions) {
				this.#end(evicted, "over-cap", false);
				changed.push(evicted);
			}
		}
		for (const record of changed) this.#notify(record);
		this.#wake();
	}

	state(identity: ResultIdentity): ResultCustodyState | undefined {
		const entry = this.#exact(identity) ?? this.#ended.get(identity.resultId);
		return entry && entry.jobIncarnation === identity.jobIncarnation ? structuredClone(entry.state) : undefined;
	}

	binding(identity: ResultIdentity, launchBinding?: ResultOwnerBinding): ResultOwnerBinding | undefined {
		const binding = this.#exact(identity)?.binding ?? launchBinding;
		return binding && this.#resolveBinding(binding);
	}

	isForegroundDelivered(identity: ResultIdentity): boolean {
		const ended = this.#ended.get(identity.resultId);
		return (
			ended !== undefined && ended.jobIncarnation === identity.jobIncarnation && ended.foregroundDelivered === true
		);
	}

	redirectMessage(identity: ResultIdentity, binding: ResultOwnerBinding, attachmentId: string): boolean {
		const entry = this.#exact(identity);
		if (!entry || entry.hasOffered || (entry.state.kind !== "scheduled" && entry.state.kind !== "held")) return false;
		const redirected: Entry = {
			...entry,
			binding: copyBinding(binding),
			ownerId: binding.owner.agentId,
			captureAttachmentId: attachmentId,
		};
		this.#records.set(entry.resultId, redirected);
		this.#refresh(redirected);
		this.#wake();
		return true;
	}

	isWatched(identity: ResultIdentity): boolean {
		return (
			(this.#exact(identity)?.watches.size ?? this.#preAcceptanceWatches.get(identity.resultId)?.scopes.size ?? 0) >
			0
		);
	}

	watch(scope: string, identity: ResultIdentity): boolean {
		const entry = this.#exact(identity);
		if (this.#ended.has(identity.resultId)) return false;
		let scopes = entry?.watches ?? this.#preAcceptanceWatches.get(identity.resultId)?.scopes;
		if (!scopes) {
			scopes = new Map();
			this.#preAcceptanceWatches.set(identity.resultId, { identity, scopes });
		}
		scopes.set(scope, (scopes.get(scope) ?? 0) + 1);
		this.#wake();
		return true;
	}

	unwatch(scope: string, identity: ResultIdentity): boolean {
		const pending = this.#preAcceptanceWatches.get(identity.resultId);
		const scopes =
			this.#exact(identity)?.watches ??
			(pending && pending.identity.jobIncarnation === identity.jobIncarnation ? pending.scopes : undefined);
		const count = scopes?.get(scope);
		if (!scopes || !count) return false;
		if (count === 1) scopes.delete(scope);
		else scopes.set(scope, count - 1);
		if (pending && scopes.size === 0) this.#preAcceptanceWatches.delete(identity.resultId);
		this.#wake();
		return true;
	}

	active(scope: string): { record: Readonly<ManagedResultRecord>; deliveryOwner: ResultOwnerIdentity }[] {
		return this.#openEntries()
			.filter(entry => entry.scope === scope || entry.ready?.scope === scope)
			.map(entry => ({ record: entry, deliveryOwner: entry.ready?.binding.owner ?? entry.binding.owner }));
	}

	attach(
		scope: string,
		binding: ResultOwnerBinding,
		deliver: Attachment["deliver"],
		proof?: ResultWitnessProof,
		readProof?: ResultWitnessReader,
	): (reason?: ResultDetachReason) => void {
		const captured = copyBinding(binding);
		const attachment: Attachment = {
			id: crypto.randomUUID(),
			scope,
			binding: captured,
			deliver,
			proof: proof && { entryIds: new Set(proof.entryIds), header: proof.header },
			readProof,
		};
		for (const previous of this.#attachments.values()) {
			if (sameResultOwner(previous.binding.owner, captured.owner)) this.#detach(previous);
		}
		this.#attachments.set(attachment.id, attachment);
		this.#refreshOpen();
		this.#wake();
		return reason => this.#detach(attachment, reason);
	}

	captureAttachment(owner: ResultOwnerIdentity, scope?: string): string | undefined {
		return Array.from(this.#attachments.values()).find(
			attachment =>
				(scope === undefined || scope === attachment.scope) && sameResultOwner(attachment.binding.owner, owner),
		)?.id;
	}

	disposeScope(scope: string): void {
		for (const attachment of this.#attachments.values()) {
			if (attachment.scope === scope) this.#detach(attachment);
		}
		for (const entry of this.#openEntries()) entry.watches.delete(scope);
		for (const [id, pending] of this.#preAcceptanceWatches) {
			pending.scopes.delete(scope);
			if (!pending.scopes.size) this.#preAcceptanceWatches.delete(id);
		}
		this.#wake();
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const attachment of this.#attachments.values()) this.#detach(attachment);
		for (;;) {
			let unresolved = false;
			for (const entry of this.#openEntries()) {
				if (entry.state.kind === "adopted" && entry.state.markerEntryId !== undefined) {
					unresolved = true;
				} else {
					this.#end(entry, "scope-closed");
				}
			}
			if (!unresolved) return;
			await this.changed;
		}
	}

	retire(owner: ResultOwnerIdentity): void {
		for (const attachment of this.#attachments.values()) {
			if (sameResultOwner(attachment.binding.owner, owner)) this.#detach(attachment);
		}
	}

	freeze(owner: ResultOwnerIdentity): () => void {
		const key = ownerKey(owner);
		this.#frozen.set(key, (this.#frozen.get(key) ?? 0) + 1);
		for (const entry of this.#openEntries()) {
			const attachment = entry.ready;
			if (!this.#isFrozen(entry, attachment)) continue;
			const state = entry.state;
			if (
				state.kind === "offered" ||
				(state.kind === "adopted" && entry.foregroundClaim && state.markerEntryId === undefined)
			) {
				entry.nextAttemptAt = Math.max(entry.nextAttemptAt, Date.now() + 1);
				this.#setState(entry, { kind: "held" });
			}
			this.#refresh(entry);
		}
		this.#wake();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const count = this.#frozen.get(key) ?? 0;
			if (count === 1) this.#frozen.delete(key);
			else this.#frozen.set(key, count - 1);
			this.#refreshOpen();
			this.#wake();
		};
	}

	beginTransfer(source: ResultOwnerBinding, target: ResultOwnerBinding): string {
		const transferId = crypto.randomUUID();
		const transfer = { transferId, source: copyBinding(source), target: copyBinding(target) };
		this.#pendingTransfers.set(transferId, transfer);
		const releaseSource = this.freeze(source.owner);
		const releaseTarget = this.freeze(target.owner);
		this.#releaseTransfers.set(transferId, () => {
			releaseSource();
			releaseTarget();
		});
		return transferId;
	}

	readonly #releaseTransfers = new Map<string, () => void>();

	finishTransfer(transferId: string, outcome: "source" | "destination"): boolean {
		const transfer = this.#pendingTransfers.get(transferId);
		if (!transfer) return false;
		this.#pendingTransfers.delete(transferId);
		if (outcome === "destination" && !sameResultOwner(transfer.source.owner, transfer.target.owner)) {
			for (const [key, destination] of this.#transferred) {
				if (sameResultOwner(destination.owner, transfer.source.owner)) this.#transferred.set(key, transfer.target);
			}
			this.#transferred.set(ownerKey(transfer.source.owner), transfer.target);
			this.retire(transfer.source.owner);
		}
		this.#releaseTransfers.get(transferId)?.();
		this.#releaseTransfers.delete(transferId);
		return true;
	}

	pendingTransfers(owner: ResultOwnerIdentity): PendingResultTransfer[] {
		return Array.from(this.#pendingTransfers.values())
			.filter(({ source, target }) =>
				[source, target].some(
					({ owner: candidate }) =>
						candidate.agentId === owner.agentId && sameConversation(candidate.conversation, owner.conversation),
				),
			)
			.map(transfer => structuredClone(transfer));
	}

	supplyWitness(binding: ResultOwnerBinding): void {
		const { attachmentId, owner, witness } = binding;
		if (!witness || !attachmentId || this.captureAttachment(owner) !== attachmentId) return;
		if (this.#witnesses.has(attachmentId)) return;
		this.#witnesses.set(attachmentId, { ...witness });
		this.#refreshOpen();
		this.#wake();
	}

	pendingMarkers(owner: ResultOwnerIdentity): PendingResultMarker[] {
		const pending: PendingResultMarker[] = [];
		for (const resultId of this.#memberships.get("adopted") ?? []) {
			const entry = this.#records.get(resultId);
			const state = entry?.state;
			if (
				entry?.binding.owner.agentId === owner.agentId &&
				state?.kind === "adopted" &&
				state.markerEntryId !== undefined &&
				sameConversation(state.claim.destination, owner.conversation)
			) {
				pending.push({
					claim: structuredClone(state.claim),
					markerEntryId: state.markerEntryId,
					writerFenced: entry.markerWriterFenced === true,
				});
			}
		}
		return pending;
	}

	isCurrentOffer(receipt: AttemptReceipt): boolean {
		const entry = this.#exact(receipt);
		const attachment = this.#attachments.get(receipt.attachmentId);
		return (
			entry?.state.kind === "offered" &&
			sameReceipt(entry.state.receipt, receipt) &&
			attachment !== undefined &&
			!entry.watches.size &&
			!this.#isFrozen(entry, attachment)
		);
	}

	adopt(receipt: AttemptReceipt, receiver: string): ClaimToken | undefined {
		const entry = this.#exact(receipt);
		const attachment = this.#attachments.get(receipt.attachmentId);
		if (!entry || !attachment || !this.isCurrentOffer(receipt)) return undefined;
		return this.#takeClaim(entry, attachment, receiver, false, receipt.attemptId);
	}

	claim(
		scope: string,
		identity: ResultIdentity,
		receiver: string,
		destination: ResultOwnerIdentity,
		aggregate?: ResultIdentity,
	): ClaimedResult | undefined {
		const entry = this.#exact(identity);
		if (
			!entry ||
			entry.state.kind === "adopted" ||
			!sameConversation(entry.binding.owner.conversation, destination.conversation)
		)
			return undefined;
		const attachment = this.#candidates(entry).find(
			candidate =>
				candidate.scope === scope &&
				sameResultOwner(candidate.binding.owner, destination) &&
				this.#hasProof(entry, candidate),
		);
		if (!attachment) return undefined;
		entry.aggregate = aggregate && { resultId: aggregate.resultId, jobIncarnation: aggregate.jobIncarnation };
		return {
			token: this.#takeClaim(entry, attachment, receiver, aggregate === undefined),
			payload: decodeResultPayload(entry.payload),
		};
	}

	#takeClaim(
		entry: Entry,
		attachment: Attachment,
		receiver: string,
		foreground: boolean,
		attemptId: string = crypto.randomUUID(),
	): ClaimToken {
		const claim: ClaimToken = {
			resultId: entry.resultId,
			jobIncarnation: entry.jobIncarnation,
			attemptId,
			attachmentId: attachment.id,
			receiver,
			destination: { ...attachment.binding.owner.conversation },
		};
		entry.foregroundClaim = foreground;
		entry.supersededOffer = foreground && (entry.state.kind === "scheduled" || entry.state.kind === "offered");
		entry.markerWriterFenced = undefined;
		entry.ready = attachment;
		this.#setState(entry, { kind: "adopted", claim });
		this.#wake();
		return structuredClone(claim);
	}

	isCurrentClaim(token: ClaimToken): boolean {
		return this.#claimed(token) !== undefined;
	}

	matchesEvalClaim(token: ClaimToken, agentId: string, durableRunId: string): boolean {
		const entry = this.#claimed(token);
		if (!entry?.foregroundClaim) return false;
		const payload = decodeResultPayload(entry.payload);
		return payload.agentId === agentId && payload.durableRunId === durableRunId;
	}

	evalClaimRuns(token: ClaimToken): EvalClaimRun[] | undefined {
		const entry = this.#claimed(token);
		if (!entry?.foregroundClaim) return undefined;
		const payload = decodeResultPayload(entry.payload);
		const runs = new Map<string, EvalClaimRun>();
		if (payload.agentId && payload.durableRunId) {
			const { agentId, durableRunId } = payload;
			runs.set(durableRunId, { agentId, durableRunId });
		}
		for (const { id, durableRunId, handedAt, aborted, workerLost } of payload.latestDetails?.agentResults ?? []) {
			if (!durableRunId || !id) continue;
			const existing = runs.get(durableRunId);
			if (existing && existing.agentId !== id) return undefined;
			runs.set(durableRunId, {
				agentId: id,
				durableRunId,
				handedAt,
				...(aborted ? { aborted: true } : {}),
				...(workerLost ? { workerLost: true } : {}),
			});
		}
		return [...runs.values()];
	}

	submitClaims(tokens: readonly ClaimToken[], markerEntryId: string): boolean {
		const entries = new Map<Entry, Extract<ResultCustodyState, { kind: "adopted" }>>();
		for (const token of tokens) {
			const entry = this.#claimed(token);
			if (!entry?.foregroundClaim || entry.state.kind !== "adopted" || entry.state.markerEntryId !== undefined) {
				return false;
			}
			entries.set(entry, entry.state);
		}
		for (const [entry, state] of entries) {
			this.#setState(entry, { ...state, markerEntryId });
		}
		if (entries.size) this.#wake();
		return true;
	}

	markMarkerWriterFenced(token: ClaimToken): boolean {
		const entry = this.#claimed(token);
		if (entry?.state.kind !== "adopted" || entry.state.markerEntryId === undefined) return false;
		if (!entry.markerWriterFenced) {
			entry.markerWriterFenced = true;
			this.#wake();
		}
		return true;
	}

	confirm(token: ClaimToken): boolean {
		const entry = this.#claimed(token);
		if (entry?.aggregate || entry?.state.kind !== "adopted" || entry.state.markerEntryId !== undefined) return false;
		this.#end(entry, "delivered");
		this.#wake();
		return true;
	}

	confirmClaims(tokens: readonly ClaimToken[], markerEntryId?: string): boolean {
		const entries = new Set<Entry>();
		for (const token of tokens) {
			const entry = this.#claimed(token);
			if (!entry?.foregroundClaim || entry.state.kind !== "adopted" || entry.state.markerEntryId !== markerEntryId)
				return false;
			entries.add(entry);
		}
		for (const entry of entries) {
			this.#end(entry, "delivered", false);
		}
		for (const entry of entries) this.#notify(entry);
		if (entries.size) this.#wake();
		return true;
	}

	abandon(token: ClaimToken, markerEntryId?: string): boolean {
		const entry = this.#claimed(token);
		if (entry?.aggregate || entry?.state.kind !== "adopted" || entry.state.markerEntryId !== markerEntryId)
			return false;
		this.#reschedule(entry);
		return true;
	}

	#exact(identity: ResultIdentity): Entry | undefined {
		const entry = this.#records.get(identity.resultId);
		return entry && entry.jobIncarnation === identity.jobIncarnation ? entry : undefined;
	}

	#claimed(token: ClaimToken): Entry | undefined {
		const entry = this.#exact(token);
		const state = entry?.state;
		return state?.kind === "adopted" &&
			sameReceipt(state.claim, token) &&
			state.claim.receiver === token.receiver &&
			sameConversation(state.claim.destination, token.destination)
			? entry
			: undefined;
	}

	#detach(attachment: Attachment, reason?: ResultDetachReason): void {
		if (!this.#attachments.delete(attachment.id)) return;
		for (const entry of this.#openEntries()) {
			if (entry.ready === attachment) entry.ready = undefined;
			const state = entry.state;
			if (
				(state.kind === "offered" && state.receipt.attachmentId === attachment.id) ||
				(reason !== "worker-lost" &&
					state.kind === "adopted" &&
					entry.foregroundClaim &&
					state.claim.attachmentId === attachment.id &&
					state.markerEntryId === undefined)
			) {
				entry.nextAttemptAt = Math.max(entry.nextAttemptAt, Date.now() + 1);
				this.#setState(entry, { kind: "held" });
			}
		}
		this.#refreshOpen();
		this.#wake();
	}

	#isFrozen(entry: Entry, attachment?: Attachment): boolean {
		return (
			this.#frozen.has(ownerKey(entry.binding.owner)) ||
			(attachment !== undefined && this.#frozen.has(ownerKey(attachment.binding.owner)))
		);
	}

	#resolveBinding(origin: ResultOwnerBinding): ResultOwnerBinding {
		const binding = this.#transferred.get(ownerKey(origin.owner)) ?? origin;
		return binding.witness || !binding.attachmentId
			? binding
			: { ...binding, witness: this.#witnesses.get(binding.attachmentId) };
	}

	#candidates(entry: Entry): Attachment[] {
		const owner = entry.binding.owner;
		const attachments = Array.from(this.#attachments.values());
		const exact = attachments.filter(candidate => sameResultOwner(owner, candidate.binding.owner));
		if (
			exact.length ||
			owner.conversation.kind !== "persistent" ||
			attachments.some(candidate => sameGeneration(owner, candidate.binding.owner))
		)
			return exact;
		return attachments.filter(
			candidate =>
				candidate.binding.owner.agentId === owner.agentId &&
				sameConversation(owner.conversation, candidate.binding.owner.conversation),
		);
	}

	#hasProof(entry: Entry, candidate: Attachment): boolean {
		const { binding } = entry;
		if (!binding.witness || this.#isFrozen(entry, candidate)) return false;
		if (sameResultOwner(binding.owner, candidate.binding.owner)) {
			if (candidate.id === (binding.attachmentId ?? entry.captureAttachmentId)) return true;
			if (binding.owner.conversation.kind === "memory") return binding.witness.kind === "live";
		}
		const witness = binding.witness;
		if (witness.kind === "header") return candidate.proof?.header === true;
		if (witness.kind !== "entry") return false;
		if (candidate.proof?.entryIds.has(witness.entryId)) return true;
		if (candidate.readProof && !candidate.readingProof) this.#readAttachmentProof(candidate, candidate.readProof);
		return false;
	}

	#readAttachmentProof(candidate: Attachment, read: ResultWitnessReader): void {
		candidate.readingProof = true;
		// Defer reads, including worker RPC callbacks, out of the synchronous
		// claim and registration paths. A replacement attachment needs its own proof.
		void Promise.resolve()
			.then(read)
			.then(
				proof => {
					candidate.readingProof = false;
					if (!proof || this.#attachments.get(candidate.id) !== candidate) return;
					candidate.readProof = undefined;
					candidate.proof = {
						entryIds: new Set([...(candidate.proof?.entryIds ?? []), ...proof.entryIds]),
						header: proof.header || candidate.proof?.header === true,
					};
					this.#refreshOpen();
					this.#wake();
				},
				error => {
					candidate.readingProof = false;
					logger.warn("Could not read the result owner's confirmed journal branch", { error: errorText(error) });
				},
			);
	}

	#refresh(entry: Entry): void {
		if (entry.state.kind !== "scheduled" && entry.state.kind !== "held") return;
		entry.binding = this.#resolveBinding(entry.binding);
		entry.ready =
			this.#closed || this.#isFrozen(entry)
				? undefined
				: this.#candidates(entry).find(candidate => this.#hasProof(entry, candidate));
		this.#setState(entry, { kind: entry.ready ? "scheduled" : "held" });
	}

	#openEntries(): Entry[] {
		return Array.from(this.#records.values());
	}

	#refreshOpen(): void {
		for (const entry of this.#openEntries()) this.#refresh(entry);
	}

	#setState(entry: Entry, state: ResultCustodyState): void {
		if (entry.state.kind !== state.kind) {
			this.#memberships.get(entry.state.kind)?.delete(entry.resultId);
			this.#memberships.get(state.kind)?.add(entry.resultId);
		}
		entry.state = state;
	}

	#end(entry: Entry, reason: ResultEnd, notify = true): void {
		if (entry.state.kind === "ended") return;
		const claim = entry.state.kind === "adopted" ? entry.state.claim : undefined;
		const state = { kind: "ended", reason } as const;
		this.#setState(entry, state);
		if (this.#records.delete(entry.resultId)) this.#bytes -= entry.payload.byteLength;
		this.#ended.set(entry.resultId, {
			jobIncarnation: entry.jobIncarnation,
			state,
			foregroundDelivered: reason === "delivered" && entry.supersededOffer,
		});
		logger.info("Async result custody ended", {
			resultId: entry.resultId,
			reason,
			receiver: claim?.receiver,
			destination: claim?.destination,
		});
		if (notify) this.#notify(entry);
	}

	#enforceBounds(): void {
		while (this.#records.size > this.limits.count || this.#bytes > this.limits.bytes) {
			const oldest = Array.from(this.#records.values()).find(
				entry => entry.state.kind === "held" || entry.state.kind === "scheduled",
			);
			if (!oldest) break;
			this.#end(oldest, "over-cap");
		}
	}

	#projectAggregateEvictions(aggregate: Entry, included: ReadonlySet<Entry>): Entry[] {
		let count = this.#records.size + 1 - included.size;
		let bytes = this.#bytes + aggregate.payload.byteLength;
		for (const member of included) bytes -= member.payload.byteLength;
		const evictions: Entry[] = [];
		for (const entry of this.#records.values()) {
			if (count <= this.limits.count && bytes <= this.limits.bytes) return evictions;
			if (included.has(entry) || (entry.state.kind !== "held" && entry.state.kind !== "scheduled")) continue;
			count--;
			bytes -= entry.payload.byteLength;
			evictions.push(entry);
		}
		if (count > this.limits.count || bytes > this.limits.bytes) evictions.push(aggregate);
		return evictions;
	}

	#wake(): void {
		this.#wakeup.resolve();
		this.#wakeup = Promise.withResolvers<void>();
		if (this.#waking) return;
		this.#waking = true;
		queueMicrotask(() => {
			this.#waking = false;
			this.#dispatch();
		});
	}

	#dispatch(): void {
		clearTimeout(this.#timer);
		const now = Date.now();
		let next = Infinity;
		// A sink can accept more work synchronously. Leave those records for the next dispatch.
		const scheduled = [...(this.#memberships.get("scheduled") ?? [])];
		for (const resultId of scheduled) {
			const entry = this.#records.get(resultId);
			if (!entry || entry.state.kind !== "scheduled" || !entry.ready || entry.watches.size) continue;
			if (entry.nextAttemptAt <= now) this.#offer(entry, entry.ready);
			else next = Math.min(next, entry.nextAttemptAt);
		}
		if (next !== Infinity) {
			this.#timer = setTimeout(() => this.#dispatch(), Math.max(1, next - Date.now()));
			this.#timer.unref();
		}
	}

	#offer(entry: Entry, attachment: Attachment): void {
		const receipt: AttemptReceipt = {
			resultId: entry.resultId,
			jobIncarnation: entry.jobIncarnation,
			attemptId: crypto.randomUUID(),
			attachmentId: attachment.id,
		};
		entry.hasOffered = true;
		this.#setState(entry, { kind: "offered", receipt });
		let outcome: ResultDeliveryOutcome | Promise<ResultDeliveryOutcome>;
		try {
			outcome = attachment.deliver(entry, { ...receipt });
		} catch (error) {
			this.#settleOffer(receipt, { kind: "failed", error });
			return;
		}
		this.#trackOffer(receipt, outcome);
	}

	#trackOffer(receipt: AttemptReceipt, outcome: ResultDeliveryOutcome | Promise<ResultDeliveryOutcome>): void {
		void Promise.resolve(outcome).then(
			settled => this.#settleOffer(receipt, settled),
			error => this.#settleOffer(receipt, { kind: "failed", error }),
		);
	}

	#settleOffer(receipt: AttemptReceipt, outcome: ResultDeliveryOutcome): void {
		const entry = this.#exact(receipt);
		if (entry?.state.kind !== "offered" || !sameReceipt(entry.state.receipt, receipt)) return;
		if (outcome?.kind !== "failed") {
			// Adoption is a separate receipt operation. A return value alone cannot settle it.
			this.#reschedule(entry);
			return;
		}
		const failure = outcome.error;
		entry.attempts++;
		const backoff = Math.min(
			RETRY_MAX_MS,
			RETRY_BASE_MS * 2 ** Math.min(entry.attempts - 1, 8) + Math.floor(Math.random() * RETRY_JITTER_MS),
		);
		entry.nextAttemptAt = Date.now() + backoff;
		this.#reschedule(entry);
		logger.warn("Async job completion delivery failed", {
			resultId: entry.resultId,
			jobId: entry.jobId,
			attempt: entry.attempts,
			nextRetryAt: entry.nextAttemptAt,
			error: errorText(failure),
		});
	}

	#queueForRetry(entry: Entry): void {
		entry.nextAttemptAt = Math.max(entry.nextAttemptAt, Date.now() + 1);
		entry.foregroundClaim = undefined;
		entry.aggregate = undefined;
		this.#setState(entry, { kind: "held" });
		this.#refresh(entry);
	}

	#reschedule(entry: Entry): void {
		this.#queueForRetry(entry);
		this.#enforceBounds();
		this.#wake();
		this.#notify(entry);
	}

	#notify(entry: Entry): void {
		const deliveryOwner = entry.ready?.binding.owner ?? entry.binding.owner;
		for (const listener of this.#listeners) {
			try {
				listener(entry, deliveryOwner);
			} catch (error) {
				logger.warn("Async result custody listener failed", { resultId: entry.resultId, error: errorText(error) });
			}
		}
	}
}
