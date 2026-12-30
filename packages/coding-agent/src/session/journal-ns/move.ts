/**
 * Move, module half (design M, Part D D.9): a writer moves only to a write-ready binding. The move reserves the
 * destination slot and its lease, records itself on both slots (the source record is the commit point, the
 * destination record its reservation), lets the owner drain at the source, copies the exact source version into an
 * independent sealed stage outside the gates, publishes that stage no-replace under both gates as a read-only snapshot,
 * verifies a single-link regular destination and its held lease, commits `destination-active`, retires the source
 * through W2 (`move-cleanup`) and binds the destination. It never links or renames the writable source. A cancelled
 * attempt withdraws a destination copy whose publication never settled, so the name is free for a retry; a settled
 * snapshot stays read-only. Every refusal names each write that failed with its I/O code and what the write left.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type BindingReceipt, bindingReceiptOf, cancelledBody, decisionUnderGate, nameState } from "./decision";
import {
	bodyOf,
	type DecisionBody,
	type DecisionRecord,
	type MoveRecord,
	newId,
	readDecision,
	writeDecision,
} from "./decision-record";
import { fsyncDirectory, identityOfStat, type SlotRecord, sameIdentity, unlinkSealed } from "./domain";
import {
	describeRefusal as describe,
	ioRefusal,
	isRefusal,
	JournalNsUsageError,
	type NsRefusal,
	type Unknown,
} from "./errors";
import { domainUnderGate, type FamilyRef, type GateToken, resolveFamily, withGatesRetrying } from "./gates";
import { PROOF_BLOCK_BYTES, readAt, sameProof } from "./proof";
import { type PublishReceipt, publishMoveStage } from "./publish";
import { holdsReservation, type IdReservation } from "./reservation";
import { retireMovedSource } from "./retire";
import { acquireSlotLease, type SlotLease } from "./slots";
import { createStage, releaseStage, type SealedStage, sealStage } from "./stage";
import { admissionTargets, coveredAdmissionCheck, fileTreeStore, physicalKey } from "./tree/file-store";
import {
	abandonProducerRebind,
	classifySlotScope,
	prepareProducerRebind,
	resolveTreeBinding,
	resumeProducerRebind,
	retargetTree,
} from "./tree/ops";
import { isProblem, notAdmitted } from "./tree/store";
import type { ProducerCapability } from "./tree/types";
import {
	bindPublished,
	liveWriterState,
	revalidateWrite,
	revokeMovedWriter,
	routeTargets,
	type WriterBinding,
	type WriterState,
} from "./writer";

export interface MoveHooks {
	afterStage?(): void;
	afterPublish?(): void;
	beforeActivate?(): void;
	afterActivate?(): void;
	beforeSourceRetire?(): void;
}

export interface MoveSettlement {
	readonly disposition: "refused" | "published-read-only" | "moved" | "moved-source-retained" | "needs-recovery";
	/** The last committed writable binding. */
	readonly binding: WriterBinding | "unresolved";
	readonly moveId: string;
	readonly sourceReceipt?: BindingReceipt;
	readonly destinationReceipt?: PublishReceipt;
	readonly retained: readonly string[];
	readonly diagnostics: readonly string[];
}

export interface MoveRequest {
	readonly writer: WriterBinding;
	readonly destination: string;
	readonly reservation: IdReservation;
	/** The destination's L1 admission receipt (a managed-child destination); validated by the tree ledger (C10). */
	readonly destinationAdmission?: ProducerCapability;
	/** C10's authorized relocation of a live producer; prepared and committed by the tree ledger (C10). */
	readonly rebindAtCommit?: ProducerCapability;
	/** Called after the move is recorded, before staging: the manager drains its queue at the source there. */
	readonly drainAtSource: () => Promise<void>;
	readonly hooks?: MoveHooks;
}

function changed(file: string, reason: string): NsRefusal {
	return { kind: "changed", path: file, reason };
}

/** The writer's receipt follows a record the move rewrote (same incarnation, a later revision). */
function refreshReceipt(state: WriterState, record: DecisionRecord): void {
	if (record.disposition === "active" && record.incarnation === state.receipt.incarnation) {
		state.receipt = bindingReceiptOf(state.route.family, record);
	}
}

/** A refusal after which the move cancelled, with what the cancellation left (`cancelUnderGate`). */
interface CancelledRefusal {
	readonly kind: "refused";
	readonly refusal: NsRefusal;
	readonly notes: readonly string[];
}

/**
 * Under both gates: the source binding still holds its version, the destination name and its alternate are absent,
 * the destination lease is taken (its slot allocated if never allocated) at a vacant or retired slot, then the move
 * record is written on the source and the reservation on the destination.
 */
function prepareUnderGate(
	gates: GateToken,
	state: WriterState,
	destination: FamilyRef,
	moveId: string,
	admission: { readonly producerId?: string; readonly rebind: boolean },
): { readonly lease: SlotLease } | NsRefusal | CancelledRefusal {
	const checked = revalidateWrite(gates, state);
	if (isRefusal(checked)) return checked;
	for (const file of [destination.path, `${destination.path}.gz`]) {
		const name = nameState(file);
		if (isRefusal(name)) return name;
		if (name.present) return { kind: "occupied", path: file };
	}
	const lease = acquireSlotLease(gates, destination);
	if (isRefusal(lease)) return lease;
	// A refusal once the source's prepared record may be installed cancels, as the drain refusal path does: each record
	// is read back and loses this move where it carries it, since an intent no operation will finish leaves the source
	// directory reading busy to every later operation. A record that cannot be read or rewritten keeps the intent, and
	// the refusal says so.
	const refuse = (refusal: NsRefusal): NsRefusal => {
		lease.release();
		return refusal;
	};
	const cancelled = (refusal: NsRefusal): CancelledRefusal => {
		const notes = cancelUnderGate(gates, state, destination, moveId);
		lease.release();
		return { kind: "refused", refusal, notes };
	};
	const found = decisionUnderGate(gates, destination);
	if (found === undefined) return refuse(changed(destination.path, "the destination slot was not allocated"));
	if (isRefusal(found)) return refuse(found);
	const target = found.record;
	if (target.disposition !== "vacant" && target.disposition !== "retired") {
		return refuse(changed(destination.path, `the destination slot is ${target.disposition}`));
	}
	const source = state.route.family;
	const record: MoveRecord = {
		operationId: moveId,
		role: "source",
		phase: "prepared",
		sessionId: state.sessionId,
		source: {
			path: source.path,
			slotKey: source.slotKey,
			incarnation: checked.record.incarnation!,
			installation: checked.record.installation!.id,
			version: checked.record.version!,
		},
		destination: { path: destination.path, slotKey: destination.slotKey },
		...(admission.producerId ? { producerId: admission.producerId } : {}),
		...(admission.rebind ? { rebind: true } : {}),
	};
	const recorded = writeDecision(
		checked.domain,
		checked.slot,
		checked.record,
		{ ...bodyOf(checked.record), move: record },
		moveId,
	);
	// The write renames and then flushes, so a refusal can come after the prepared record is installed: the clearing
	// reads the source record back and removes this move from it only when it carries this move.
	if (isRefusal(recorded)) return cancelled(recorded);
	refreshReceipt(state, recorded);
	const reserved = writeDecision(
		domainUnderGate(gates, destination),
		found.slot,
		target,
		{ ...bodyOf(target), move: { ...record, role: "destination" } },
		moveId,
	);
	if (isRefusal(reserved)) return cancelled(reserved);
	return { lease };
}

/** Copy the source's bytes `[0, length)` through its pinned descriptor into a stage beside the destination, sealed. */
async function stageCopy(state: WriterState, destination: FamilyRef): Promise<SealedStage | NsRefusal> {
	const version = state.receipt.version;
	const stage = createStage(destination);
	if (isRefusal(stage)) return stage;
	let sealed: SealedStage | NsRefusal;
	try {
		const buffer = new Uint8Array(PROOF_BLOCK_BYTES);
		for (let position = 0; position < version.length;) {
			const fd = state.fd;
			if (fd === undefined) {
				releaseStage(stage);
				return changed(state.route.family.path, "the source binding ended while it was staged");
			}
			const got = await readAt(fd, buffer, Math.min(buffer.length, version.length - position), position);
			if (got === 0) break;
			let written = 0;
			while (written < got) written += fs.writeSync(stage.fd, buffer, written, got - written, position + written);
			position += got;
		}
		sealed = await sealStage(stage);
	} catch (error) {
		releaseStage(stage);
		return ioRefusal(destination.path, error);
	}
	if (isRefusal(sealed)) {
		releaseStage(stage);
		return sealed;
	}
	if (!sameProof(sealed.proof, version)) {
		releaseStage(sealed);
		return changed(state.route.family.path, "outdated-stage: the source bytes changed while they were staged");
	}
	return sealed;
}

/** A slot and its decision record, read under the gate (`decisionUnderGate`). */
interface FoundRecord {
	readonly slot: SlotRecord;
	readonly record: DecisionRecord;
}

/**
 * Write `body` over a record that carries this move, and say what a refused write left (design M.3). The write
 * renames and then flushes, so the record is read back: a write that renamed before its flush failed is installed
 * with its durability not confirmed, one that did not take effect leaves the move's intent, and one whose record
 * cannot be read back leaves it unknown. Each note names the refusal with its error. Returns the record on disk when
 * this write is installed.
 */
function rewriteForMove(
	gates: GateToken,
	family: FamilyRef,
	found: FoundRecord,
	body: DecisionBody,
	moveId: string,
	step: string,
	notes: string[],
): DecisionRecord | undefined {
	const domain = domainUnderGate(gates, family);
	const written = writeDecision(domain, found.slot, found.record, body, moveId);
	if (!isRefusal(written)) return written;
	const installed = readDecision(domain, found.slot);
	if (isRefusal(installed)) {
		notes.push(
			`the move's intent may stay on ${family.path}: its ${step} failed (${describe(written)}) ` +
				`and its record could not be read back (${describe(installed)})`,
		);
		return undefined;
	}
	const own =
		installed.decisionId === found.record.decisionId &&
		installed.revision === found.record.revision + 1 &&
		installed.operationId === moveId;
	if (own) {
		notes.push(
			`the move's ${step} is installed on ${family.path}, but its durability is not confirmed ` +
				`(${describe(written)}): flush ${domain.dir} again`,
		);
		return installed;
	}
	notes.push(`the move's intent stays on ${family.path}: its ${step} did not take effect (${describe(written)})`);
	return undefined;
}

/**
 * The cancellation of a destination publication that never settled: a refused settle write left the record
 * `create-pending`, carrying this move, with the move's copy at the name. The copy is this move's own and was never
 * adopted, and the source stays the writable journal, so the copy is removed and the create intent is cancelled to
 * the slot's previous disposition without the move, as W1 cancels an intent whose name is absent: the name is free
 * for a retry. Another file at the name, or a name that cannot be read or removed, keeps the intent, and the note
 * says why. Returns the body that cancels the intent.
 */
function withdrawUnsettledCopy(family: FamilyRef, record: DecisionRecord, notes: string[]): DecisionBody | undefined {
	const intent = record.intent;
	if (intent?.installation.reason !== "move") {
		notes.push(`the move's intent stays on ${family.path}: its pending create is not this move's publication`);
		return undefined;
	}
	const name = nameState(family.path);
	if (isRefusal(name)) {
		notes.push(`the move's intent stays on ${family.path}: its unsettled copy could not be read (${describe(name)})`);
		return undefined;
	}
	if (name.present) {
		if (!name.regular || !sameIdentity(name.identity, intent.installation.identity)) {
			notes.push(`the move's intent stays on ${family.path}: another file holds the name of its unsettled copy`);
			return undefined;
		}
		try {
			unlinkSealed(family.path);
		} catch (error) {
			const after = nameState(family.path);
			if (isRefusal(after) || after.present) {
				const failed = describe(ioRefusal(family.path, error));
				const unread = isRefusal(after) ? `, and the name could not be read after it (${describe(after)})` : "";
				notes.push(
					`the move's intent stays on ${family.path}: its unsettled copy was not removed (${failed})${unread}`,
				);
				return undefined;
			}
		}
		try {
			fsyncDirectory(family.dir);
		} catch (error) {
			notes.push(
				`the move's unsettled copy at ${family.path} is removed, but the removal's durability is not confirmed ` +
					`(${describe(ioRefusal(family.dir, error))}): flush ${family.dir} again`,
			);
		}
	}
	const { move: _move, ...rest } = cancelledBody(record, intent);
	return rest;
}

/**
 * Under both gates: end the attempt with the source authoritative. A reservation whose move never published is
 * cleared; a publication that never settled is withdrawn (`withdrawUnsettledCopy`); a published snapshot keeps the
 * record at `source-active` (it is never adopted); the source record loses the move. Returns what the cancellation
 * left that the move's refusal must say, each with its error: an intent that stays, a write whose durability is not
 * confirmed, a withdrawn copy.
 */
function cancelUnderGate(gates: GateToken, state: WriterState, destination: FamilyRef, moveId: string): string[] {
	const notes: string[] = [];
	for (const family of [destination, state.route.family]) {
		const found = decisionUnderGate(gates, family);
		if (found === undefined) continue;
		if (isRefusal(found)) {
			notes.push(
				`any intent of this move stays on ${family.path}: its cancellation could not read the record (${describe(found)})`,
			);
			continue;
		}
		const { move, ...rest } = bodyOf(found.record);
		if (move?.operationId !== moveId) continue;
		const { disposition } = found.record;
		let body: DecisionBody | undefined;
		if (family !== destination || disposition === "vacant" || disposition === "retired") body = rest;
		else if (disposition === "read-only") body = { ...rest, move: { ...move, phase: "source-active" } };
		else if (disposition === "create-pending") body = withdrawUnsettledCopy(family, found.record, notes);
		else notes.push(`the move's intent stays on ${family.path}: its record is ${disposition}`);
		if (!body) continue;
		const written = rewriteForMove(gates, family, found, body, moveId, "cancellation", notes);
		if (written && disposition === "create-pending") {
			notes.push(`the move's unsettled copy at ${family.path} is withdrawn: the name is free`);
		}
		if (written && family !== destination) refreshReceipt(state, written);
	}
	return notes;
}

/** The commit's outcome (kinds distinct from every `NsRefusal` kind). */
type Committed =
	| CancelledRefusal
	| {
			readonly kind: "published-read-only";
			readonly receipt: PublishReceipt;
			readonly privateLinkKept: boolean;
			readonly diagnostics: string[];
	  }
	| {
			readonly kind: "moved";
			readonly writer: WriterBinding;
			readonly receipt: PublishReceipt;
			readonly sourceRetained: boolean;
			/** The committed move record (the source's, phase `destination-active`): the tree ledger settles from it. */
			readonly move: MoveRecord;
			readonly diagnostics: string[];
	  }
	| { readonly kind: "unresolved"; readonly refusal: NsRefusal; readonly receipt: PublishReceipt };

/**
 * Mark both records `source-active`: the published snapshot stays read-only and the source stays writable. Returns a
 * note, with its error, for each record whose mark was refused (`rewriteForMove`).
 */
function finishSourceActive(gates: GateToken, state: WriterState, destination: FamilyRef, moveId: string): string[] {
	const notes: string[] = [];
	for (const family of [destination, state.route.family]) {
		const found = decisionUnderGate(gates, family);
		if (found === undefined) continue;
		if (isRefusal(found)) {
			notes.push(
				`any intent of this move stays on ${family.path}: its source-active mark could not read the record (${describe(found)})`,
			);
			continue;
		}
		const move = found.record.move;
		if (move?.operationId !== moveId) continue;
		const body = { ...bodyOf(found.record), move: { ...move, phase: "source-active" as const } };
		const written = rewriteForMove(gates, family, found, body, moveId, "source-active mark", notes);
		if (written && family !== destination) refreshReceipt(state, written);
	}
	return notes;
}

/** The final commit under both gates (design M.2-3). */
function commitUnderGate(
	gates: GateToken,
	writer: WriterBinding,
	state: WriterState,
	destination: FamilyRef,
	moveId: string,
	sealed: SealedStage,
	lease: SlotLease,
	hooks: MoveHooks,
	admission: { readonly capability?: ProducerCapability; readonly rebindOperationId?: string },
): Committed {
	const cancel = (refusal: NsRefusal): Committed => ({
		kind: "refused",
		refusal,
		notes: cancelUnderGate(gates, state, destination, moveId),
	});
	const source = state.route.family;
	const checked = revalidateWrite(gates, state);
	if (isRefusal(checked)) return cancel(checked);
	const move = checked.record.move;
	if (move?.operationId !== moveId || move.role !== "source" || move.phase !== "prepared") {
		return cancel(changed(source.path, "the move record on the source changed"));
	}
	if (!sameProof(checked.record.version!, sealed.proof)) {
		return cancel(changed(source.path, "outdated-stage: the source advanced after its stage was sealed"));
	}
	if (!lease.held) return cancel(changed(destination.path, "the destination lease is not held"));
	// L1 at the destination, in the publishing commit (D.9): the destination admission, or this move's own prepared
	// rebind; a standalone destination needs neither.
	const admitted = coveredAdmissionCheck(gates, destination, admission.capability, admission.rebindOperationId);
	if (isRefusal(admitted)) return cancel(admitted);
	const published = publishMoveStage(gates, destination, sealed, {
		operationId: moveId,
		sessionId: state.sessionId,
		...(admitted.capability ? { capability: admitted.capability } : {}),
	});
	if (isRefusal(published)) return cancel(published);
	hooks.afterPublish?.();
	const found = lstatOf(destination.path);
	const regular =
		found !== undefined &&
		!isRefusal(found) &&
		found.isFile() &&
		found.nlink === 1n &&
		sameIdentity(identityOfStat(found), sealed.identity);
	if (!published.singleLink || !regular || !lease.held) {
		const notes = finishSourceActive(gates, state, destination, moveId);
		const kept = published.privateLinkKept ? ` (${describe(published.privateLinkKept)})` : "";
		const unread = isRefusal(found) ? ` (${describe(found)})` : "";
		const why = published.singleLink
			? `the destination is not a single-link regular file with its lease held${unread}`
			: `the stage's private link could not be removed${kept}: the destination is a sealed snapshot`;
		return {
			kind: "published-read-only",
			receipt: published.receipt,
			privateLinkKept: !published.singleLink,
			diagnostics: [why, ...notes],
		};
	}
	hooks.beforeActivate?.();
	// destination-active: the source record first (the move's commit point), then the destination's. The commit also
	// marks the source read-only (design M.3): no reader of its disposition alone takes it for a writable binding.
	const committedMove: MoveRecord = { ...move, phase: "destination-active" };
	const committed = writeDecision(
		checked.domain,
		checked.slot,
		checked.record,
		{ ...bodyOf(checked.record), disposition: "read-only", move: committedMove },
		moveId,
	);
	const durability: string[] = [];
	if (isRefusal(committed)) {
		// The write renames the complete record over the old one and then flushes the directory, so an error can
		// come from either step: the outcome follows the record on disk, not the error (design M.3). A record that
		// reads `destination-active` is this move's commit point, however the flush ended, and the phases are never
		// put back; one that cannot be read leaves the move unresolved for the next open to settle, so no path ends
		// with no writable binding and nothing said.
		const installed = readDecision(checked.domain, checked.slot);
		if (isRefusal(installed)) {
			// Authority may have moved with the record: the old writer stops, as on the other unresolved paths.
			revokeMovedWriter(writer);
			lease.release();
			return {
				kind: "unresolved",
				refusal: {
					kind: "needs-recovery",
					path: source.path,
					reason:
						"outcome unknown: the source decision could not be read back after its write " +
						`(${describe(committed)}; ${describe(installed)})`,
					evidence: [describe(committed), describe(installed)],
				},
				receipt: published.receipt,
			};
		}
		if (installed.move?.operationId !== moveId || installed.move.phase !== "destination-active") {
			const notes = finishSourceActive(gates, state, destination, moveId);
			return {
				kind: "published-read-only",
				receipt: published.receipt,
				privateLinkKept: false,
				diagnostics: [`destination-active was not committed (${describe(committed)})`, ...notes],
			};
		}
		durability.push(
			`destination-active is installed on the source but its durability is not confirmed ` +
				`(${describe(committed)}): flush ${checked.domain.dir} again`,
		);
	}
	const destinationDomain = domainUnderGate(gates, destination);
	const destinationSlot = destinationDomain.slots.get(destination.slotKey)!;
	const snapshot = published.record;
	const activated = writeDecision(
		destinationDomain,
		destinationSlot,
		snapshot,
		{ ...bodyOf(snapshot), disposition: "active", move: { ...snapshot.move!, phase: "destination-active" } },
		moveId,
	);
	if (isRefusal(activated)) {
		// Authority moved with the source record; the destination record is rolled forward by its recovery.
		revokeMovedWriter(writer);
		lease.release();
		return { kind: "unresolved", refusal: activated, receipt: published.receipt };
	}
	hooks.afterActivate?.();
	const diagnostics: string[] = [...durability];
	hooks.beforeSourceRetire?.();
	const retired = retireMovedSource(gates, state, bindingReceiptOf(destination, activated));
	let sourceRetained = false;
	if (isRefusal(retired)) {
		// The old name stays as this move's read-only snapshot: record that before its lease is released.
		sourceRetained = true;
		diagnostics.push(`the source was not retired (${describe(retired)})`);
		const kept = decisionUnderGate(gates, source);
		if (isRefusal(kept)) {
			diagnostics.push(
				`the move's intent stays on ${source.path}: its retained mark could not read the record (${describe(kept)})`,
			);
		} else if (kept !== undefined && kept.record.move?.operationId === moveId) {
			const body = {
				...bodyOf(kept.record),
				disposition: kept.record.disposition === "active" ? ("read-only" as const) : kept.record.disposition,
				move: { ...kept.record.move, retained: true },
			};
			rewriteForMove(gates, source, kept, body, moveId, "retained mark", diagnostics);
		}
	}
	revokeMovedWriter(writer);
	const bound = bindPublished(gates, destination, lease, activated);
	if (isRefusal(bound)) {
		lease.release();
		return { kind: "unresolved", refusal: bound, receipt: published.receipt };
	}
	return {
		kind: "moved",
		writer: bound,
		receipt: published.receipt,
		sourceRetained,
		move: committedMove,
		diagnostics,
	};
}

/** The destination name's `lstat`, for the single-link check after publication; a failed `lstat` is its refusal. */
function lstatOf(file: string): fs.BigIntStats | undefined | NsRefusal {
	try {
		return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	} catch (error) {
		return ioRefusal(file, error);
	}
}

/**
 * Reserves the destination slot and lease, records the move (source directory) and destination reservation, lets the
 * owner drain at the source, stages the exact source version outside the gates, publishes the stage no-replace under
 * both gates, verifies a single-link regular destination and its lease, commits destination-active, retires the
 * source through W2 and binds the destination. Never links or renames the writable source. The ID reservation is the
 * caller's and is held throughout.
 */
export async function moveOwnedNoReplace(request: MoveRequest): Promise<MoveSettlement> {
	const { writer } = request;
	const hooks = request.hooks ?? {};
	const moveId = newId();
	const state = liveWriterState(writer);
	const settle = (
		disposition: MoveSettlement["disposition"],
		binding: WriterBinding | "unresolved",
		more: Partial<MoveSettlement> = {},
	): MoveSettlement => ({ disposition, binding, moveId, retained: [], diagnostics: [], ...more });
	if (isRefusal(state)) return settle("refused", "unresolved", { diagnostics: [describe(state)] });
	if (writer.mode !== "owner") throw new JournalNsUsageError("a move takes the owner's binding");
	const source = state.route.family;
	const sourceReceipt = state.receipt;
	// A refusal after the move cancelled carries what the cancellation left (`cancelUnderGate`), after the refusal.
	const refused = (refusal: NsRefusal | Unknown, notes: readonly string[] = []): MoveSettlement =>
		settle("refused", writer, { sourceReceipt: state.receipt, diagnostics: [describe(refusal), ...notes] });
	if (!holdsReservation(request.reservation, state.sessionId)) {
		return refused(changed(source.path, `the reservation for ${state.sessionId} is not held`));
	}
	const destination = resolveFamily(request.destination, "mutate");
	if (isRefusal(destination)) return refused(destination);
	if (destination.entry !== "journal") {
		return refused({ kind: "protected", path: destination.path, entry: destination.entry });
	}
	if (sameIdentity(destination.dirIdentity, source.dirIdentity) && destination.slotKey === source.slotKey) {
		return refused(changed(destination.path, "a move needs another slot than its source"));
	}
	if (state.snapshots > 0) return refused({ kind: "busy", path: source.path });
	// L1 (D.9): a managed-child destination needs `destinationAdmission` or this move's prepared rebind.
	const scope = classifySlotScope(destination);
	if (isProblem(scope)) return refused(scope);
	const { destinationAdmission, rebindAtCommit } = request;
	if (scope.kind === "managed-child" && !destinationAdmission && !rebindAtCommit) {
		return refused(notAdmitted(destination.path, "missing"));
	}
	if (rebindAtCommit && (scope.kind !== "managed-child" || rebindAtCommit.childKey !== physicalKey(source.path))) {
		return refused(
			changed(source.path, "rebindAtCommit names the source's capability and a managed-child destination"),
		);
	}
	const scopes = admissionTargets(destination);
	if (isProblem(scopes)) return refused(scopes);
	const targets = [...routeTargets(state.route), destination, ...scopes];
	const producerId = (rebindAtCommit ?? destinationAdmission)?.producerId;
	const prepared = await withGatesRetrying(targets, gates =>
		prepareUnderGate(gates, state, destination, moveId, { producerId, rebind: rebindAtCommit !== undefined }),
	);
	if ("kind" in prepared) {
		return prepared.kind === "refused" ? refused(prepared.refusal, prepared.notes) : refused(prepared);
	}
	const { lease } = prepared;
	let rebinding: ProducerCapability | undefined;
	// A refusal before destination-active cancels the prepared rebind: the source capability stays admitted. A
	// cancellation that is refused leaves the rebind prepared, and the move says so with the refusal.
	const abandonRebind = async (): Promise<readonly string[]> => {
		if (!rebinding) return [];
		const abandoned = await abandonProducerRebind(rebinding, moveId);
		if (abandoned.kind === "abandoned") return [];
		return [`the move's prepared producer rebind stays: its cancellation was refused (${describe(abandoned)})`];
	};
	const abandon = async (refusal: NsRefusal | Unknown, stage?: SealedStage): Promise<MoveSettlement> => {
		const cancelled = await withGatesRetrying(targets, gates => cancelUnderGate(gates, state, destination, moveId));
		const notes = Array.isArray(cancelled)
			? cancelled
			: [
					`any intent of this move stays on ${source.path} and ${destination.path}: ` +
						`its cancellation could not take their gates (${describe(cancelled)})`,
				];
		const rebindNotes = await abandonRebind();
		if (stage) releaseStage(stage);
		lease.release();
		return refused(refusal, [...notes, ...rebindNotes]);
	};
	if (rebindAtCommit && scope.kind === "managed-child") {
		const preparation = await prepareProducerRebind(rebindAtCommit, scope, moveId);
		if (isProblem(preparation)) return abandon(preparation);
		rebinding = preparation.capability;
	}
	try {
		await request.drainAtSource();
	} catch (error) {
		return abandon(ioRefusal(source.path, error));
	}
	// Staging fences title edits and replacement on this binding (as a snapshot does); appends go on at the source.
	state.snapshots++;
	let staged: SealedStage | NsRefusal;
	try {
		staged = await stageCopy(state, destination);
	} finally {
		state.snapshots--;
	}
	if (isRefusal(staged)) return abandon(staged);
	const sealed: SealedStage = staged;
	hooks.afterStage?.();
	const admission = rebinding
		? { capability: rebinding, rebindOperationId: moveId }
		: destinationAdmission
			? { capability: destinationAdmission }
			: {};
	const committed = await withGatesRetrying(targets, gates =>
		commitUnderGate(gates, writer, state, destination, moveId, sealed, lease, hooks, admission),
	);
	if (isRefusal(committed) || committed.kind === "unknown") return abandon(committed, sealed);
	const rebindNotes =
		committed.kind === "refused" || committed.kind === "published-read-only" ? await abandonRebind() : [];
	switch (committed.kind) {
		case "refused":
			releaseStage(sealed);
			lease.release();
			return refused(committed.refusal, [...committed.notes, ...rebindNotes]);
		case "published-read-only":
			// A refused private-link cleanup keeps the stage's reservation, so stage GC never reclaims that link.
			if (!committed.privateLinkKept) releaseStage(sealed);
			lease.release();
			return settle("published-read-only", writer, {
				sourceReceipt: state.receipt,
				destinationReceipt: committed.receipt,
				retained: [destination.path],
				diagnostics: [...committed.diagnostics, ...rebindNotes],
			});
		case "unresolved":
			releaseStage(sealed);
			return settle("needs-recovery", "unresolved", {
				sourceReceipt,
				destinationReceipt: committed.receipt,
				retained: [source.path, destination.path],
				diagnostics: [describe(committed.refusal)],
			});
		case "moved": {
			releaseStage(sealed);
			const diagnostics = [...committed.diagnostics];
			// destination-active decided the prepared rebind and the tree record's handoff: both settle from the committed
			// move record, by the same steps recovery runs after a stop.
			const unsettled = await settleCommittedMove(committed.move);
			if (unsettled) diagnostics.push(unsettled);
			return settle(committed.sourceRetained ? "moved-source-retained" : "moved", committed.writer, {
				sourceReceipt,
				destinationReceipt: committed.receipt,
				retained: committed.sourceRetained ? [source.path] : [],
				diagnostics,
			});
		}
	}
}

/** Under the gates: the incarnation the move installed at its destination, while the destination record names it. */
function destinationIncarnation(
	gates: GateToken,
	move: MoveRecord,
	destination: FamilyRef,
): { readonly incarnation?: string } | NsRefusal {
	const found = decisionUnderGate(gates, destination);
	if (isRefusal(found)) return found;
	const record = found?.record;
	const holds = record?.move?.operationId === move.operationId && record.move.role === "destination";
	return holds && record.incarnation ? { incarnation: record.incarnation } : {};
}

/**
 * The tree ledger's half of a committed move (D.6, D.9; design L Follow), settled from what the move persisted: the
 * prepared rebind of `rebindAtCommit` turns `rebound` with its source entries `revoked`, and a moved root's tree record
 * follows to the destination incarnation. The move runs it after its commit, and `resolveBinding` runs it on either
 * slot after a stop; each step is idempotent. Returns `undefined` when nothing is owed (or the record is of a move
 * that never committed), else why the ledger still owes the handoff.
 */
export async function settleCommittedMove(move: MoveRecord): Promise<string | undefined> {
	// Only a committed move's records say `destination-active`: the source's is the commit point, and the
	// destination's is written by that commit or rolled forward from it.
	if (move.phase !== "destination-active") return undefined;
	const owed: string[] = [];
	if (move.rebind && move.producerId) {
		const destination = resolveFamily(move.destination.path, "read");
		const scope = isRefusal(destination) ? destination : classifySlotScope(destination);
		const resumed = isProblem(scope)
			? scope
			: scope.kind === "managed-child"
				? await resumeProducerRebind(scope, move.producerId, move.operationId)
				: undefined;
		if (resumed && isProblem(resumed)) owed.push(`the prepared rebind was not activated (${describe(resumed)})`);
	}
	const followed = await followTree(move);
	if (followed) owed.push(followed);
	return owed.length > 0 ? owed.join("; ") : undefined;
}

/**
 * L "Follow": a moved root's file tree record moves to the destination root key in one commit, under the gates of
 * both directories. Only the record that still names the moved incarnation (the matching root token) is this move's;
 * a record of another incarnation at the source name is left. A handoff another process races is read again.
 */
async function followTree(move: MoveRecord): Promise<string | undefined> {
	let last = "";
	for (let attempt = 0; attempt < 3; attempt++) {
		const binding = await resolveTreeBinding(fileTreeStore(), move.source.path);
		if ("kind" in binding) {
			// The record lives in the source's directory: a directory that is gone holds none.
			if (binding.kind === "no-record" || directoryGone(path.dirname(move.source.path))) return undefined;
			return `the tree record was not read (${describe(binding)})`;
		}
		if (binding.record.root.incarnation !== move.source.incarnation) return undefined;
		const source = resolveFamily(move.source.path, "read");
		if (isRefusal(source)) return `the moved source cannot be resolved (${describe(source)})`;
		const destination = resolveFamily(move.destination.path, "read");
		if (isRefusal(destination)) return `the move's destination cannot be resolved (${describe(destination)})`;
		const target = await withGatesRetrying([source, destination], gates =>
			destinationIncarnation(gates, move, destination),
		);
		if (isRefusal(target) || "kind" in target) return `the destination record was not read (${describe(target)})`;
		if (!target.incarnation) {
			return "the tree record names the moved incarnation, and the destination slot no longer holds this move";
		}
		const followed = await retargetTree(binding, {
			rootKey: move.destination.path,
			incarnation: target.incarnation,
			moveId: move.operationId,
		});
		if (!isProblem(followed)) return undefined;
		last = describe(followed);
	}
	return `the tree record did not follow the move (${last})`;
}

function directoryGone(dir: string): boolean {
	try {
		return fs.statSync(dir, { throwIfNoEntry: false }) === undefined;
	} catch {
		return false;
	}
}
