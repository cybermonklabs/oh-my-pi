/**
 * W1 decision records: `D/.omp-ns/decisions/<slotId>`, one per allocated slot, created with the slot before its
 * allocation line and replaced only under the directory's gate by a complete staged successor (stage in
 * `.omp-ns/tmp/`, then rename). A missing, unreadable, mismatched or corrupt record is `needs-recovery`: it is never
 * recreated, and the slot is never read as vacant.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import {
	appendAllocation,
	createExclusive,
	fsyncDirectory,
	type GatedDomain,
	isIdentity,
	type SlotRecord,
} from "./domain";
import { describeRefusal, errorCode, ioRefusal, isRefusal, type NsRefusal } from "./errors";
import { nsPath } from "./names";
import type { FileIdentity } from "./native";
import type { ByteProof } from "./proof";
import { isCapabilityState } from "./tree/store";
import type { CapabilityState } from "./tree/types";

export const DECISION_FORMAT = "omp-ns-decision/1";

/**
 * `vacant`: never bound. `create-pending`: a W1 create intent is recorded and not yet settled. `active`: a live
 * journal installation. `read-only`: a published read-only installation (an archive or an archive member).
 * `retire-pending` and `retired`: W2 retirement (settled by the retirement module). `recovery-pending`: a slot an
 * operator's backup recovery allocated, with a new incarnation and no installation, vacant only to that recovery.
 */
export type Disposition =
	| "vacant"
	| "create-pending"
	| "active"
	| "read-only"
	| "retire-pending"
	| "retired"
	| "recovery-pending";

export type InstallationKind = "journal" | "archive" | "archive-member" | "export-member";

/** The live binding a cold copy was made from (archive and archive-member installations). */
export interface InstallationSource {
	readonly slotKey: string;
	readonly incarnation: string;
	readonly installation: string;
	readonly version: ByteProof;
}

/** One whole file the module installed in the slot, with the evidence W1.1 names. */
export interface Installation {
	readonly id: string;
	readonly kind: InstallationKind;
	readonly reason: string;
	readonly identity: FileIdentity;
	readonly proof: ByteProof;
	/** Archives: the proof of the decoded live version the archive holds. */
	readonly sourceProof?: ByteProof;
	/** Cold copies: the source binding they were made from. */
	readonly source?: InstallationSource;
	/** Archive members: the archive copy whose artifact directory holds this one. */
	readonly destination?: { readonly path: string; readonly installation: string };
}

/** A W1 create intent: the successor evidence, recorded before the no-replace publication. */
export interface CreateIntent {
	readonly operationId: string;
	readonly sessionId?: string;
	readonly incarnation: string;
	readonly installation: Installation;
	/** The protected stage the successor came from. */
	readonly stage: { readonly path: string; readonly identity: FileIdentity };
	/** The disposition a cancelled intent returns to. */
	readonly previous: IntentPrevious;
}

/** What a create intent may start from: a vacant or retired slot, or (a backup recovery) its recovery state. */
export type IntentPrevious = "vacant" | "retired" | "recovery-pending" | "active";

const INTENT_PREVIOUS: Record<IntentPrevious, true> = {
	vacant: true,
	retired: true,
	"recovery-pending": true,
	active: true,
};

/** The settled retirement of an incarnation (W2); written by the retirement module. */
export interface RetireRecord {
	readonly incarnation: string;
	readonly reason: "archive" | "move-cleanup" | "delete" | "replica-expiry";
	readonly operationId: string;
	/** Reason "archive": the archive copy that justified it. */
	readonly archive?: { readonly path: string; readonly installation: string };
}

/** An operator's backup recovery record (design B), written under the offline migration lock. */
export interface RecoveryRecord {
	readonly operationId: string;
	readonly backup: { readonly path: string; readonly identity: FileIdentity; readonly proof: ByteProof };
	/** The incarnation the recovery publishes into: the slot's active one, else a new one. */
	readonly incarnation: string;
}

/** A pending multi-scope tree intent marked on a child slot's record (D.6 "Multi-scope commits"). */
export interface SlotMark {
	readonly operationId: string;
	readonly intentPath: string;
	readonly dirs: readonly string[];
}

/**
 * A move's protected record (design M.2-3), on both slots: the source's record is the move's commit point, and the
 * destination's is the reservation that points to it. `prepared`: the move is reserved and may publish its sealed
 * snapshot; `source-active`: the attempt ended with the source authoritative (a destination snapshot stays read-only);
 * `destination-active`: authority moved to the destination incarnation. `retained`: the source name was kept as a
 * read-only snapshot after authority moved.
 */
export interface MoveRecord {
	readonly operationId: string;
	readonly role: "source" | "destination";
	readonly phase: "prepared" | "source-active" | "destination-active";
	readonly sessionId: string;
	readonly source: {
		readonly path: string;
		readonly slotKey: string;
		readonly incarnation: string;
		readonly installation: string;
		readonly version: ByteProof;
	};
	readonly destination: { readonly path: string; readonly slotKey: string };
	readonly retained?: boolean;
	/**
	 * The producer ID of the destination's admission (`destinationAdmission`, or the prepared rebind of
	 * `rebindAtCommit`, whose entries name this move's operation ID): recovery re-admits with it.
	 */
	readonly producerId?: string;
	/**
	 * `rebindAtCommit`: the producer `producerId` is relocated from the source slot. Its prepared `rebinding` entries
	 * name this move's operation ID; the `destination-active` commit decides them, and recovery activates them from this
	 * record (D.9 "the move record names the prepared entry, so recovery resumes or cancels it").
	 */
	readonly rebind?: boolean;
}

const MOVE_PHASES: Record<MoveRecord["phase"], true> = {
	prepared: true,
	"source-active": true,
	"destination-active": true,
};

/**
 * The slot is the source of its own incarnation's committed move (`destination-active`): authority moved to the
 * destination, and the source name is a read-only snapshot (design M.3).
 */
export function isCommittedMoveSource(record: DecisionBody): boolean {
	const move = record.move;
	return (
		move?.role === "source" && move.phase === "destination-active" && move.source.incarnation === record.incarnation
	);
}

/**
 * Why a backup recovery may not take this slot (D.8: a slot "carrying a move redirect refuses `changed`"): a committed
 * move made another slot authoritative, or an interrupted move reserved this slot for its destination. `undefined`
 * when no move redirects it (no move, an attempt that ended `source-active`, a prepared move whose source this slot
 * still is, or the destination a committed move made authoritative).
 */
export function moveRedirectOf(record: DecisionBody): string | undefined {
	const move = record.move;
	if (move?.role === "source" && move.phase === "destination-active") {
		return `its journal moved to ${move.destination.path} (move ${move.operationId})`;
	}
	if (move?.role === "destination" && move.phase === "prepared") {
		return `an interrupted move from ${move.source.path} reserved it (move ${move.operationId})`;
	}
	return undefined;
}

/** The disposition a cancelled retirement returns to: a committed move's source stays read-only (design M.3). */
export function retiredFrom(record: DecisionBody): "active" | "read-only" {
	return isCommittedMoveSource(record) ? "read-only" : "active";
}

/** The changed extent of an in-place write and the SHA-256 (hex) of its intended bytes. */
export interface WriteExtent {
	readonly offset: number;
	readonly length: number;
	readonly digest: string;
	/** Title edits: the SHA-256 (hex) of the bytes the edit replaces. */
	readonly previous?: string;
}

/**
 * A W1 write intent of an active slot, committed before the bytes change and cleared by the settlement: an append or
 * an in-place title edit (an extent of the installed file), or a whole replacement by a sealed stage (W1.4).
 */
export interface WriteIntent {
	readonly operationId: string;
	readonly kind: "append" | "title" | "replace";
	/** The confirmed version the write starts from. */
	readonly predecessor: ByteProof;
	/** The version the completed write leaves. */
	readonly successor: ByteProof;
	/** Appends and title edits. */
	readonly extent?: WriteExtent;
	/** Replacements: the successor installation and the protected stage it comes from. */
	readonly installation?: Installation;
	readonly stage?: { readonly path: string; readonly identity: FileIdentity };
}

const WRITE_KINDS: Record<WriteIntent["kind"], true> = { append: true, title: true, replace: true };

/** The fields a decision update replaces; the module keeps the record's identity, revision and operation. */
export interface DecisionBody {
	readonly disposition: Disposition;
	readonly sessionId?: string;
	readonly incarnation?: string;
	readonly installation?: Installation;
	/** The confirmed byte version of the installation. */
	readonly version?: ByteProof;
	readonly intent?: CreateIntent;
	readonly retired?: RetireRecord;
	readonly recovery?: RecoveryRecord;
	/** A pending append, title edit or replacement of the active installation. */
	readonly write?: WriteIntent;
	readonly pendingTreeIntent?: SlotMark;
	/** A move's record on its source or destination slot (written only by the move module). */
	readonly move?: MoveRecord;
	/** L1: the state of the producer capability this child slot was published or bound under (tree ledger). */
	readonly capability?: CapabilityState;
}

export interface DecisionRecord extends DecisionBody {
	readonly format: typeof DECISION_FORMAT;
	readonly decisionId: string;
	readonly slotId: string;
	readonly slotKey: string;
	readonly revision: number;
	/** The operation whose update committed this revision. */
	readonly operationId: string;
}

const DISPOSITIONS: Record<Disposition, true> = {
	vacant: true,
	"create-pending": true,
	active: true,
	"read-only": true,
	"retire-pending": true,
	retired: true,
	"recovery-pending": true,
};

const INSTALLATION_KINDS: Record<InstallationKind, true> = {
	journal: true,
	archive: true,
	"archive-member": true,
	"export-member": true,
};

const RETIRE_REASONS: Record<RetireRecord["reason"], true> = {
	archive: true,
	"move-cleanup": true,
	delete: true,
	"replica-expiry": true,
};

export function decisionPath(dir: string, slot: SlotRecord): string {
	return nsPath(dir, "decisions", slot.slotId);
}

export function newId(): string {
	return randomBytes(16).toString("hex");
}

function isObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

function isProof(value: unknown): value is ByteProof {
	if (!isObject(value) || !("length" in value) || !("blocks" in value) || !("tail" in value)) return false;
	return typeof value.length === "number" && typeof value.blocks === "string" && typeof value.tail === "string";
}

function isSource(value: unknown): value is InstallationSource {
	if (!isObject(value) || !("slotKey" in value) || !("incarnation" in value)) return false;
	if (!("installation" in value) || !("version" in value)) return false;
	const fields = [value.slotKey, value.incarnation, value.installation];
	return fields.every(field => typeof field === "string") && isProof(value.version);
}

function isPathInstallation(value: unknown): value is { path: string; installation: string } {
	if (!isObject(value) || !("path" in value) || !("installation" in value)) return false;
	return typeof value.path === "string" && typeof value.installation === "string";
}

function absentOr(value: object, key: string, check: (field: unknown) => boolean): boolean {
	if (!(key in value)) return true;
	const field: unknown = Reflect.get(value, key);
	return field === undefined || check(field);
}

function isInstallation(value: unknown): value is Installation {
	if (!isObject(value) || !("id" in value) || !("kind" in value) || !("reason" in value)) return false;
	if (!("identity" in value) || !("proof" in value)) return false;
	if (typeof value.id !== "string" || typeof value.reason !== "string") return false;
	if (typeof value.kind !== "string" || !Object.hasOwn(INSTALLATION_KINDS, value.kind)) return false;
	if (!isIdentity(value.identity) || !isProof(value.proof)) return false;
	return (
		absentOr(value, "sourceProof", isProof) &&
		absentOr(value, "source", isSource) &&
		absentOr(value, "destination", isPathInstallation)
	);
}

function isIntent(value: unknown): value is CreateIntent {
	if (!isObject(value) || !("operationId" in value) || !("incarnation" in value)) return false;
	if (!("installation" in value) || !("stage" in value) || !("previous" in value)) return false;
	if (typeof value.operationId !== "string" || typeof value.incarnation !== "string") return false;
	if (typeof value.previous !== "string" || !Object.hasOwn(INTENT_PREVIOUS, value.previous)) return false;
	if (!isInstallation(value.installation)) return false;
	const stage = value.stage;
	return (
		isObject(stage) &&
		"path" in stage &&
		typeof stage.path === "string" &&
		"identity" in stage &&
		isIdentity(stage.identity)
	);
}

function isExtent(value: unknown): value is WriteExtent {
	if (!isObject(value) || !("offset" in value) || !("length" in value) || !("digest" in value)) return false;
	if (typeof value.offset !== "number" || typeof value.length !== "number" || typeof value.digest !== "string") {
		return false;
	}
	return absentOr(value, "previous", field => typeof field === "string");
}

function isStageRef(value: unknown): value is { path: string; identity: FileIdentity } {
	return (
		isObject(value) &&
		"path" in value &&
		typeof value.path === "string" &&
		"identity" in value &&
		isIdentity(value.identity)
	);
}

function isWriteIntent(value: unknown): value is WriteIntent {
	if (!isObject(value) || !("operationId" in value) || !("kind" in value)) return false;
	if (!("predecessor" in value) || !("successor" in value)) return false;
	if (typeof value.operationId !== "string" || typeof value.kind !== "string") return false;
	if (!Object.hasOwn(WRITE_KINDS, value.kind)) return false;
	if (!isProof(value.predecessor) || !isProof(value.successor)) return false;
	if (!absentOr(value, "extent", isExtent) || !absentOr(value, "installation", isInstallation)) return false;
	if (!absentOr(value, "stage", isStageRef)) return false;
	const extent = "extent" in value ? value.extent : undefined;
	const installation = "installation" in value ? value.installation : undefined;
	const stage = "stage" in value ? value.stage : undefined;
	return value.kind === "replace" ? installation !== undefined && stage !== undefined : extent !== undefined;
}

function isMark(value: unknown): value is SlotMark {
	if (!isObject(value) || !("operationId" in value) || !("intentPath" in value) || !("dirs" in value)) return false;
	if (typeof value.operationId !== "string" || typeof value.intentPath !== "string") return false;
	return Array.isArray(value.dirs) && value.dirs.every(dir => typeof dir === "string");
}

function isRetired(value: unknown): value is RetireRecord {
	if (!isObject(value) || !("operationId" in value) || !("reason" in value) || !("incarnation" in value)) return false;
	if (typeof value.operationId !== "string" || typeof value.incarnation !== "string") return false;
	if (typeof value.reason !== "string" || !Object.hasOwn(RETIRE_REASONS, value.reason)) return false;
	return absentOr(value, "archive", isPathInstallation);
}

function isRecovery(value: unknown): value is RecoveryRecord {
	if (!isObject(value) || !("operationId" in value) || !("backup" in value) || !("incarnation" in value)) return false;
	if (typeof value.operationId !== "string" || typeof value.incarnation !== "string") return false;
	const backup = value.backup;
	if (!isObject(backup) || !("path" in backup) || !("identity" in backup) || !("proof" in backup)) return false;
	return typeof backup.path === "string" && isIdentity(backup.identity) && isProof(backup.proof);
}

function isMove(value: unknown): value is MoveRecord {
	if (!isObject(value) || !("operationId" in value) || !("role" in value) || !("phase" in value)) return false;
	if (!("sessionId" in value) || !("source" in value) || !("destination" in value)) return false;
	if (typeof value.operationId !== "string" || typeof value.sessionId !== "string") return false;
	if (value.role !== "source" && value.role !== "destination") return false;
	if (typeof value.phase !== "string" || !Object.hasOwn(MOVE_PHASES, value.phase)) return false;
	const { source, destination } = value;
	if (!isObject(source) || !("path" in source) || !("slotKey" in source) || !("version" in source)) return false;
	if (!("incarnation" in source) || !("installation" in source) || !isProof(source.version)) return false;
	const fields = [source.path, source.slotKey, source.incarnation, source.installation];
	if (!fields.every(field => typeof field === "string")) return false;
	if (!isObject(destination) || !("path" in destination) || !("slotKey" in destination)) return false;
	if (typeof destination.path !== "string" || typeof destination.slotKey !== "string") return false;
	if (!absentOr(value, "producerId", field => typeof field === "string")) return false;
	if (!absentOr(value, "rebind", field => typeof field === "boolean")) return false;
	return absentOr(value, "retained", field => typeof field === "boolean");
}

/** What is wrong with a decision body, if anything: each disposition carries exactly the evidence it needs. */
export function bodyProblem(body: DecisionBody): string | undefined {
	if (!Object.hasOwn(DISPOSITIONS, body.disposition)) return "the disposition is unknown";
	if (body.installation !== undefined && !isInstallation(body.installation)) return "the installation is malformed";
	if (body.version !== undefined && !isProof(body.version)) return "the confirmed version is malformed";
	if (body.intent !== undefined && !isIntent(body.intent)) return "the create intent is malformed";
	if (body.retired !== undefined && !isRetired(body.retired)) return "the retirement is malformed";
	if (body.recovery !== undefined && !isRecovery(body.recovery)) return "the recovery record is malformed";
	if (body.pendingTreeIntent !== undefined && !isMark(body.pendingTreeIntent)) return "the tree mark is malformed";
	if (body.move !== undefined && !isMove(body.move)) return "the move record is malformed";
	if (body.write !== undefined && !isWriteIntent(body.write)) return "the write intent is malformed";
	if (body.write !== undefined && body.disposition !== "active") return "only an active record holds a write intent";
	if (body.capability !== undefined && !isCapabilityState(body.capability)) return "the capability state is malformed";
	if (body.sessionId !== undefined && typeof body.sessionId !== "string") return "the session ID is malformed";
	if (body.incarnation !== undefined && typeof body.incarnation !== "string") return "the incarnation is malformed";
	const installed = body.disposition === "active" || body.disposition === "read-only";
	if (installed && (!body.installation || !body.incarnation || !body.version)) {
		return `an ${body.disposition} record names no installation, incarnation or version`;
	}
	if (body.disposition === "create-pending" && !body.intent) return "a create-pending record names no intent";
	if (body.disposition !== "create-pending" && body.intent) return "only a create-pending record holds an intent";
	if (body.disposition === "retired" && !body.retired) return "a retired record names no retirement";
	if (body.disposition === "recovery-pending" && (!body.recovery || !body.incarnation || body.installation)) {
		return "a recovery-pending record names a recovery and an incarnation and no installation";
	}
	const holdsRecovery = body.disposition === "recovery-pending" || body.disposition === "active";
	if (body.recovery && !holdsRecovery && body.disposition !== "create-pending") {
		return "only a recovery-pending, active or create-pending record holds a recovery";
	}
	return undefined;
}

/** The record `text` as a record, or what is wrong with it. */
function parseDecision(text: string): DecisionRecord | string {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return "the decision record is not valid JSON";
	}
	if (!isObject(value)) return "the decision record is not an object";
	const record: Partial<Record<keyof DecisionRecord, unknown>> = value;
	if (record.format !== DECISION_FORMAT) return `the decision record format is not ${DECISION_FORMAT}`;
	if (typeof record.decisionId !== "string" || typeof record.slotId !== "string") return "the record names no slot";
	if (typeof record.slotKey !== "string" || typeof record.operationId !== "string") return "the record is incomplete";
	if (typeof record.revision !== "number" || !Number.isInteger(record.revision) || record.revision < 1) {
		return "the decision revision is malformed";
	}
	if (typeof record.disposition !== "string" || !Object.hasOwn(DISPOSITIONS, record.disposition)) {
		return "the disposition is unknown";
	}
	// The fields were each checked or are checked by `bodyProblem`, which rejects anything malformed.
	const parsed = value as DecisionRecord;
	return bodyProblem(parsed) ?? parsed;
}

function recoveryRefusal(dir: string, slot: SlotRecord, reason: string): NsRefusal {
	return { kind: "needs-recovery", path: decisionPath(dir, slot), reason, evidence: [decisionPath(dir, slot)] };
}

/**
 * The decision record of an allocated slot, read under the directory's gate. Missing, unreadable, corrupt or another
 * slot's record is `needs-recovery` (W1.3): neither this slot nor its alternate may proceed, and nothing recreates it.
 */
export function readDecision(domain: GatedDomain, slot: SlotRecord): DecisionRecord | NsRefusal {
	let text: string;
	try {
		text = fs.readFileSync(decisionPath(domain.dir, slot), "utf8");
	} catch (error) {
		const why = errorCode(error) === "ENOENT" ? "is missing" : `is unreadable (${errorCode(error) ?? "error"})`;
		return recoveryRefusal(domain.dir, slot, `the decision record of slot ${slot.slotKey} ${why}`);
	}
	const record = parseDecision(text);
	if (typeof record === "string") return recoveryRefusal(domain.dir, slot, record);
	if (record.slotId !== slot.slotId || record.slotKey !== slot.slotKey) {
		return recoveryRefusal(domain.dir, slot, "the decision record belongs to another slot");
	}
	return record;
}

/** Stage `record` in `.omp-ns/tmp/` and flush it; returns the staged path. */
function stageRecord(dir: string, record: DecisionRecord): string {
	const staged = nsPath(dir, "tmp", `decision.${record.slotId}.${randomBytes(8).toString("hex")}`);
	createExclusive(staged, `${JSON.stringify(record)}\n`);
	return staged;
}

/** The first record of a slot, written before its allocation line (so an allocated slot always has one). */
function createDecision(dir: string, slot: SlotRecord): void {
	const record: DecisionRecord = {
		format: DECISION_FORMAT,
		decisionId: newId(),
		slotId: slot.slotId,
		slotKey: slot.slotKey,
		revision: 1,
		operationId: newId(),
		disposition: "vacant",
	};
	const staged = stageRecord(dir, record);
	fs.renameSync(staged, decisionPath(dir, slot));
	fsyncDirectory(nsPath(dir, "decisions"));
}

/**
 * Allocate the slot `slotKey` selects, under the domain's held gate: its lease record, then its decision record
 * (vacant), then its allocation line. `occupied` when the registry already allocated it.
 */
export function allocateSlot(domain: GatedDomain, slotKey: string): SlotRecord | NsRefusal {
	return appendAllocation(domain, slotKey, record => createDecision(domain.dir, record));
}

/** Commit hook between a record's rename and the return to the caller (a test stops a process there). */
export type AfterCommit = (file: string) => void;

/**
 * Replace `current` by `body` at the next revision under the held gate: the complete successor is staged, flushed
 * and renamed over the record. The caller checked `current` under the same gate.
 */
export function writeDecision(
	domain: GatedDomain,
	slot: SlotRecord,
	current: DecisionRecord,
	body: DecisionBody,
	operationId: string,
	afterCommit?: AfterCommit,
): DecisionRecord | NsRefusal {
	const problem = bodyProblem(body);
	if (problem) return { kind: "changed", path: decisionPath(domain.dir, slot), reason: problem };
	const next: DecisionRecord = {
		...body,
		format: DECISION_FORMAT,
		decisionId: current.decisionId,
		slotId: current.slotId,
		slotKey: current.slotKey,
		revision: current.revision + 1,
		operationId,
	};
	const file = decisionPath(domain.dir, slot);
	try {
		const staged = stageRecord(domain.dir, next);
		fs.renameSync(staged, file);
		fsyncDirectory(nsPath(domain.dir, "decisions"));
	} catch (error) {
		return ioRefusal(file, error);
	}
	afterCommit?.(file);
	return next;
}

/** What a refused {@link writeDecision} left on disk, read back under the same gate. */
export type RefusedWrite =
	| { readonly kind: "installed"; readonly record: DecisionRecord }
	| { readonly kind: "not-installed" }
	| { readonly kind: "unread"; readonly refusal: NsRefusal };

/**
 * Read back the record after a refused {@link writeDecision} of `current` by `operationId`, under the same gate. The
 * write renames and then flushes, so its refusal can come after its successor is installed. `installed`: the record is
 * that successor (the same decision, the next revision, the same operation), so the write took effect and only its
 * durability is not confirmed. `not-installed`: the record is another one, so the write did not take effect.
 * `unread`: the record cannot be read back, so the write may or may not have taken effect.
 */
export function readBackRefusedWrite(
	domain: GatedDomain,
	slot: SlotRecord,
	current: DecisionRecord,
	operationId: string,
): RefusedWrite {
	const record = readDecision(domain, slot);
	if (isRefusal(record)) return { kind: "unread", refusal: record };
	const own =
		record.decisionId === current.decisionId &&
		record.revision === current.revision + 1 &&
		record.operationId === operationId;
	return own ? { kind: "installed", record } : { kind: "not-installed" };
}

/** The words for a refused record write: what it is, what it makes of its subject, and what it followed. */
export interface RefusedWriteWords {
	/** The subject of the write, as the reason starts: "the publication". */
	readonly subject: string;
	/** What the write makes of the subject when it takes effect: "settled", "cancelled". */
	readonly done: string;
	/** The write itself: "settle", "cancellation". */
	readonly step: string;
	/** The reason when the write did not take effect. */
	readonly notInstalled: string;
	/** The failure the write followed, if any: "the publication was refused (...)". */
	readonly after?: string;
}

/**
 * The reason of a refused {@link writeDecision} of `current` by `operationId`, from the record read back
 * ({@link readBackRefusedWrite}): `notInstalled` when the write did not take effect; that the subject is `done` with
 * the write's durability not confirmed when it took effect; that the subject may not be `done` when the record cannot
 * be read back. Each one names the write's error, and the read's error where there is one.
 */
export function refusedWriteReason(
	domain: GatedDomain,
	slot: SlotRecord,
	current: DecisionRecord,
	operationId: string,
	refused: NsRefusal,
	words: RefusedWriteWords,
): string {
	const left = readBackRefusedWrite(domain, slot, current, operationId);
	const failed = describeRefusal(refused);
	switch (left.kind) {
		case "not-installed":
			return words.notInstalled;
		case "installed":
			return (
				`${words.subject} is ${words.done} (its record at ${decisionPath(domain.dir, slot)} reads ` +
				`${left.record.disposition}), but the ${words.step}'s durability is not confirmed (${failed}): ` +
				`flush ${nsPath(domain.dir, "decisions")} again${words.after ? `; ${words.after}` : ""}`
			);
		case "unread":
			return (
				`${words.subject} may not be ${words.done}: its ${words.step} failed (${failed}) and its record could ` +
				`not be read back (${describeRefusal(left.refusal)})${words.after ? ` after ${words.after}` : ""}`
			);
	}
}

/** The body of a record (what an update replaces). */
export function bodyOf(record: DecisionRecord): DecisionBody {
	const { format: _f, decisionId: _d, slotId: _s, slotKey: _k, revision: _r, operationId: _o, ...body } = record;
	return body;
}

/**
 * The `pendingTreeIntent` marks of an allocated slot, for the gate's check before a commit runs. A record that cannot
 * be read refuses (`needs-recovery`), so no commit runs on an unknown record.
 */
export function readSlotMarks(domain: GatedDomain, slot: SlotRecord): readonly SlotMark[] | NsRefusal {
	const record = readDecision(domain, slot);
	if (isRefusal(record)) return record;
	return record.pendingTreeIntent ? [record.pendingTreeIntent] : [];
}
