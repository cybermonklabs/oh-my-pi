import { isMainThread } from "node:worker_threads";
import { errorText, logger, postmortem } from "@oh-my-pi/pi-utils";
import type { StructuredSubagentOutput } from "../task/task-details";
import type { AsyncJobDetails, AsyncJobOrigin, AsyncJobType } from "./job-manager";
import type { JobResultTail } from "./job-output";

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

/** An adopted delivery attempt. Only the receiver that adopted it may confirm or abandon it. */
export interface ClaimToken extends AttemptReceipt {
	readonly receiver: string;
	readonly destination: ConversationAuthorityKey;
}

/**
 * What a delivery sink reports. `adopted`: the receiver adopted the attempt itself. `declined`: the receiver did
 * not take the result, and custody keeps it for a later offer. `withdrawn`: the result has no receiver any more
 * (its delivery scope closed), so custody ends it. `failed`: the attempt is retried after a backoff.
 */
export type ResultDeliveryOutcome =
	| { readonly kind: "adopted" }
	| { readonly kind: "declined"; readonly reason: string }
	| { readonly kind: "withdrawn"; readonly reason: string }
	/**
	 * The sink failed. `retry` says what follows: a retry after a backoff (the default), the result held without
	 * one until it can be offered again (`"hold"`), or no retry, which ends it as withdrawn (`"never"`).
	 */
	| { readonly kind: "failed"; readonly error: unknown; readonly retry?: "hold" | "never" };

export interface ResultPayload {
	readonly text: string;
	readonly type: AsyncJobType;
	readonly status: "completed" | "failed" | "cancelled";
	readonly startTime: number;
	readonly endTime?: number;
	readonly label: string;
	readonly generation: number;
	readonly origin?: AsyncJobOrigin;
	readonly holdsRun?: boolean;
	readonly deadlineAt?: number;
	readonly resultTail?: JobResultTail;
	readonly request?: string;
	readonly deliveryGroup?: string;
	readonly toolCallId?: string;
	readonly intent?: string;
	readonly agentId?: string;
	readonly agentOutputPublished?: boolean;
	readonly structured?: StructuredSubagentOutput;
	readonly latestDetails?: AsyncJobDetails;
	readonly command?: string;
	readonly lostBytes?: number;
}

export type ResultEnd = "delivered" | "withdrawn" | "over-cap" | "scope-closed";

export type ResultCustodyState =
	| { readonly kind: "scheduled" }
	| { readonly kind: "held" }
	| { readonly kind: "offered"; readonly receipt: AttemptReceipt }
	| { readonly kind: "adopted"; readonly claim: ClaimToken }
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

export interface PendingResultTransfer {
	readonly transferId: string;
	readonly source: ResultOwnerBinding;
	readonly target: ResultOwnerBinding;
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
	/** A sink failed it under a watch: held, not scheduled, until its last watch ends. */
	heldForWatch?: boolean;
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
	const resultTail = copyJson(payload.resultTail, new Set()) as ResultPayload["resultTail"];
	const full: ResultPayload = { ...payload, structured, latestDetails: details, resultTail };
	const encoded = encodePayload(full);
	if (encoded.byteLength <= maxBytes) return { bytes: encoded };

	const truncation = details?.meta?.truncation;
	const artifactId = truncation?.artifactId;
	const preview: ResultPayload = {
		type: full.type,
		status: full.status,
		startTime: full.startTime,
		endTime: full.endTime,
		generation: full.generation,
		origin: full.origin,
		holdsRun: full.holdsRun,
		deadlineAt: full.deadlineAt,
		deliveryGroup: full.deliveryGroup && trimText(full.deliveryGroup, 256),
		request: full.request && trimText(full.request, 256),
		text: "",
		label: trimText(full.label, 256),
		intent: full.intent && trimText(full.intent, 256),
		agentId: full.agentId && trimText(full.agentId, 256),
		agentOutputPublished: full.agentOutputPublished,
		latestDetails: {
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
		generation: full.generation,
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

/** Results still open at exit: custody never ended them, so no receiver confirmed them. */
export function formatResultCustodyExit(records: Iterable<Pick<ResultCustodyRecord, "resultId" | "state">>): {
	heldAtExit: ResultId[];
} {
	const heldAtExit: ResultId[] = [];
	for (const { resultId, state } of records) {
		if (state.kind !== "ended") heldAtExit.push(resultId);
	}
	return { heldAtExit };
}

/**
 * Keeps each settled background result until exactly one receiver adopts and confirms it, in the conversation
 * the result belongs to. A receiver that goes away (a parked or disposed session, a switched transcript) leaves
 * the result held; the next attachment that proves it owns the launch conversation receives it.
 */
/** A sink failure as a log line: an error's message, else its text; never throws on a hostile value. */
function failureText(failure: unknown): string {
	try {
		if (failure instanceof Error) return failure.message;
	} catch {
		// A revoked proxy cannot be inspected.
	}
	return errorText(failure);
}

export class ResultCustody {
	static #global?: ResultCustody;

	static global(): ResultCustody {
		if (!isMainThread) throw new Error("Async result custody must be accessed through the main thread");
		if (!ResultCustody.#global) {
			const holder = new ResultCustody();
			let reported = false;
			const reportExit = () => {
				if (reported) return;
				reported = true;
				const { heldAtExit } = formatResultCustodyExit(holder.#records.values());
				if (heldAtExit.length) logger.warn("Async results held-at-exit", { resultIds: heldAtExit });
				logger.flush();
			};
			postmortem.register("async-result-custody", reportExit, { exitOnly: true, afterOthers: true });
			process.once("exit", reportExit);
			ResultCustody.#global = holder;
		}
		return ResultCustody.#global;
	}

	readonly #records = new Map<ResultId, Entry>();
	readonly #ended = new Map<
		ResultId,
		{ jobIncarnation: JobIncarnation; state: Extract<ResultCustodyState, { kind: "ended" }> }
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
	readonly #releaseTransfers = new Map<string, () => void>();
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

	/** Settles at the next change of any record, attachment, watch or freeze. */
	get changed(): Promise<void> {
		return this.#wakeup.promise;
	}

	subscribe(listener: (record: ManagedResultRecord, deliveryOwner: ResultOwnerIdentity) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/** Take custody of a settled result once per ResultId; a later accept of the same id is ignored. */
	accept(
		scope: string,
		identity: ResultIdentity,
		jobId: string,
		ownerId: string | undefined,
		origin: ResultOwnerBinding,
		payload: ResultPayload,
		withdrawn: boolean,
		captureAttachmentId?: string,
	): void {
		if (this.#accepted.has(identity.resultId)) return;
		const end = withdrawn ? "withdrawn" : this.#closed ? "scope-closed" : undefined;
		const { bytes, lostBytes } = end ? { bytes: emptyPayload } : serializeResult(payload, this.limits.resultBytes);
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
		this.#preAcceptanceWatches.delete(entry.resultId);
		this.#accepted.add(entry.resultId);
		if (end) {
			this.#end(entry, end);
			return;
		}
		this.#records.set(entry.resultId, entry);
		this.#memberships.get("held")?.add(entry.resultId);
		this.#bytes += entry.payload.byteLength;
		this.#refresh(entry);
		this.#enforceBounds();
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

	payload(identity: ResultIdentity): ResultPayload | undefined {
		const entry = this.#exact(identity);
		return entry ? decodeResultPayload(entry.payload) : undefined;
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
		const entry = this.#exact(identity);
		if (entry && scopes.size === 0) this.#releaseWatchHold(entry);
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
	): () => void {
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
		// The source of an earlier transfer is live again as its own conversation (a resumed fork original): its
		// results from now on stay with it. Results the transfer already rebound keep their copy.
		this.#transferred.delete(ownerKey(captured.owner));
		this.#attachments.set(attachment.id, attachment);
		this.#refreshOpen();
		this.#wake();
		return () => this.#detach(attachment);
	}

	captureAttachment(owner: ResultOwnerIdentity, scope?: string): string | undefined {
		return Array.from(this.#attachments.values()).find(
			attachment =>
				(scope === undefined || scope === attachment.scope) && sameResultOwner(attachment.binding.owner, owner),
		)?.id;
	}

	/**
	 * A delivery scope (one job manager) closes: its attachments and watches go, and the results it bound to its
	 * own scope-local owners end, since no attachment can name those owners again. Results bound to a session's
	 * conversation stay held for the next attachment that proves it owns that conversation.
	 */
	disposeScope(scope: string): void {
		for (const attachment of this.#attachments.values()) {
			if (attachment.scope === scope) this.#detach(attachment);
		}
		for (const entry of this.#openEntries()) {
			entry.watches.delete(scope);
			if (!entry.watches.size) this.#releaseWatchHold(entry);
			if (entry.scope === scope && entry.binding.owner.rootToken === scope && entry.state.kind !== "adopted") {
				this.#end(entry, "scope-closed");
			}
		}
		for (const [id, pending] of this.#preAcceptanceWatches) {
			pending.scopes.delete(scope);
			if (!pending.scopes.size) this.#preAcceptanceWatches.delete(id);
		}
		this.#wake();
	}

	close(): void {
		this.#closed = true;
		for (const attachment of this.#attachments.values()) this.#detach(attachment);
		for (const entry of this.#openEntries()) this.#end(entry, "scope-closed");
		this.#wake();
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
			if (!this.#isFrozen(entry, entry.ready)) continue;
			if (entry.state.kind === "offered") {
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

	/**
	 * Adopt the current offer for `receiver`. Adopting the same attempt again returns its open claim, so a sink
	 * whose wrapper already adopted the attempt can still settle it itself.
	 */
	adopt(receipt: AttemptReceipt, receiver: string): ClaimToken | undefined {
		const entry = this.#exact(receipt);
		const state = entry?.state;
		if (state?.kind === "adopted" && sameReceipt(state.claim, receipt)) return structuredClone(state.claim);
		const attachment = this.#attachments.get(receipt.attachmentId);
		if (!entry || !attachment || !this.isCurrentOffer(receipt)) return undefined;
		const claim: ClaimToken = {
			resultId: entry.resultId,
			jobIncarnation: entry.jobIncarnation,
			attemptId: receipt.attemptId,
			attachmentId: attachment.id,
			receiver,
			destination: { ...attachment.binding.owner.conversation },
		};
		entry.ready = attachment;
		this.#setState(entry, { kind: "adopted", claim });
		this.#wake();
		return structuredClone(claim);
	}

	isCurrentClaim(token: ClaimToken): boolean {
		return this.#claimed(token) !== undefined;
	}

	confirm(token: ClaimToken): boolean {
		const entry = this.#claimed(token);
		if (!entry) return false;
		this.#end(entry, "delivered");
		this.#wake();
		return true;
	}

	/** Give an adopted result back for the next offer. */
	abandon(token: ClaimToken): boolean {
		const entry = this.#claimed(token);
		if (!entry) return false;
		this.#reschedule(entry);
		return true;
	}

	/**
	 * End an open result without a receiver: acknowledged by its owner (`withdrawn`), or recovered by a foreground
	 * read (`delivered`). An adopted claim ends too; its receiver's later confirm or abandon is refused.
	 */
	withdraw(identity: ResultIdentity, reason: "delivered" | "withdrawn"): boolean {
		const entry = this.#exact(identity);
		if (!entry) return false;
		this.#end(entry, reason);
		this.#wake();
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

	#detach(attachment: Attachment): void {
		if (!this.#attachments.delete(attachment.id)) return;
		for (const entry of this.#openEntries()) {
			if (entry.ready === attachment) entry.ready = undefined;
			const state = entry.state;
			if (state.kind === "offered" && state.receipt.attachmentId === attachment.id) {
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
		// registration paths. A replacement attachment needs its own proof.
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

	#releaseWatchHold(entry: Entry): void {
		if (!entry.heldForWatch) return;
		entry.heldForWatch = false;
		this.#refresh(entry);
	}

	#refresh(entry: Entry): void {
		if (entry.state.kind !== "scheduled" && entry.state.kind !== "held") return;
		entry.binding = this.#resolveBinding(entry.binding);
		entry.ready =
			this.#closed || this.#isFrozen(entry) || (entry.heldForWatch && entry.watches.size > 0)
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

	#end(entry: Entry, reason: ResultEnd): void {
		if (entry.state.kind === "ended") return;
		const claim = entry.state.kind === "adopted" ? entry.state.claim : undefined;
		const state = { kind: "ended", reason } as const;
		this.#setState(entry, state);
		if (this.#records.delete(entry.resultId)) this.#bytes -= entry.payload.byteLength;
		this.#ended.set(entry.resultId, { jobIncarnation: entry.jobIncarnation, state });
		// A closed scope or the cap drops the result before any receiver took it: say so where an operator looks.
		const context = { resultId: entry.resultId, jobId: entry.jobId, reason, receiver: claim?.receiver };
		if (reason === "scope-closed" || reason === "over-cap") logger.info("Async result custody ended", context);
		else logger.debug("Async result custody ended", context);
		this.#notify(entry);
	}

	#enforceBounds(): void {
		while (this.#records.size > this.limits.count || this.#bytes > this.limits.bytes) {
			const oldest = Array.from(this.#records.values()).find(
				entry => entry.state.kind === "held" || entry.state.kind === "scheduled",
			);
			if (!oldest) break;
			logger.warn("Async result exceeded custody capacity", { resultId: oldest.resultId, jobId: oldest.jobId });
			this.#end(oldest, "over-cap");
		}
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
		this.#setState(entry, { kind: "offered", receipt });
		let outcome: ResultDeliveryOutcome | Promise<ResultDeliveryOutcome>;
		try {
			outcome = attachment.deliver(entry, { ...receipt });
		} catch (error) {
			this.#settleOffer(receipt, { kind: "failed", error });
			return;
		}
		void Promise.resolve(outcome).then(
			settled => this.#settleOffer(receipt, settled),
			error => this.#settleOffer(receipt, { kind: "failed", error }),
		);
	}

	/**
	 * Settle an attempt by what its sink reported. An attempt still offered, or adopted by this same attempt and
	 * reported as not landed, is settled here; any other state means the attempt was revoked or already settled.
	 */
	#settleOffer(receipt: AttemptReceipt, outcome: ResultDeliveryOutcome): void {
		const entry = this.#exact(receipt);
		const state = entry?.state;
		const offered = state?.kind === "offered" && sameReceipt(state.receipt, receipt);
		const adopted = state?.kind === "adopted" && sameReceipt(state.claim, receipt) && outcome?.kind !== "adopted";
		if (!entry || (!offered && !adopted)) return;
		if (outcome?.kind === "withdrawn") {
			this.#end(entry, "withdrawn");
			this.#wake();
			return;
		}
		// Adoption is a separate receipt operation. A return value alone cannot settle it.
		if (outcome?.kind === "failed") {
			if (outcome.retry === undefined) {
				this.#backOff(entry, outcome.error);
			} else {
				entry.attempts++;
				this.#warnFailed(entry, outcome.error);
				if (outcome.retry === "never") {
					this.#end(entry, "withdrawn");
					this.#wake();
					return;
				}
				entry.heldForWatch = entry.watches.size > 0;
			}
		}
		this.#reschedule(entry);
	}

	#backOff(entry: Entry, failure: unknown): void {
		entry.attempts++;
		const backoff = Math.min(
			RETRY_MAX_MS,
			RETRY_BASE_MS * 2 ** Math.min(entry.attempts - 1, 8) + Math.floor(Math.random() * RETRY_JITTER_MS),
		);
		entry.nextAttemptAt = Date.now() + backoff;
		this.#warnFailed(entry, failure, entry.nextAttemptAt);
	}

	#warnFailed(entry: Entry, failure: unknown, nextRetryAt?: number): void {
		logger.warn("Async job completion delivery failed", {
			resultId: entry.resultId,
			jobId: entry.jobId,
			attempt: entry.attempts,
			...(nextRetryAt === undefined ? {} : { nextRetryAt }),
			error: failureText(failure),
		});
	}

	#reschedule(entry: Entry): void {
		entry.nextAttemptAt = Math.max(entry.nextAttemptAt, Date.now() + 1);
		this.#setState(entry, { kind: "held" });
		this.#refresh(entry);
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
