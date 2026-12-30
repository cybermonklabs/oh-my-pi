/**
 * W1 decisions at module level: the authoritative restart lookup (`resolveBinding`), the revision-checked update
 * (`updateBindingDecision`), and the W1.5 resolution of an interrupted create that both share with publication.
 * A record is read under the directory's gate; a file's proof is streamed from a pinned descriptor outside every
 * gate and revalidated under the gate before anything settles.
 */
import * as fs from "node:fs";
import {
	bodyOf,
	bodyProblem,
	type CreateIntent,
	type DecisionBody,
	type DecisionRecord,
	decisionPath,
	readDecision,
	type RetireRecord,
	retiredFrom,
	type SlotMark,
	type WriteIntent,
	writeDecision,
} from "./decision-record";
import { identityOfStat, O_NOFOLLOW, type SlotRecord, sameIdentity } from "./domain";
import { describeRefusal, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal, type Unknown } from "./errors";
import { domainUnderGate, type FamilyRef, type GateToken, gateCovers, resolveFamily, withGatesRetrying } from "./gates";
import { journalNsHooks } from "./hooks";
import { settleCommittedMove } from "./move";
import type { FileIdentity } from "./native";
import { type ByteProof, proofOrRefusal, sameProof } from "./proof";
import { probeSlotLease } from "./slots";

export interface BindingReceipt {
	readonly __brand: "BindingReceipt";
	readonly family: FamilyRef;
	readonly sessionId: string;
	readonly incarnation: string;
	readonly installation: string;
	readonly identity: FileIdentity;
	readonly version: ByteProof;
	readonly decisionRevision: number;
}

export type BindingResolution =
	| { readonly kind: "active"; readonly receipt: BindingReceipt }
	| { readonly kind: "vacant"; readonly why: "never-bound" | "retired"; readonly retired?: RetireRecord }
	| { readonly kind: "read-only"; readonly why: "published-read-only" | "source-retained"; readonly path: string }
	| NsRefusal;

export interface DecisionExpectation {
	readonly decisionId: string;
	readonly revision: number;
	readonly disposition: string;
}

/** What is at a public name, read without following a final link. */
export type NameState =
	| { readonly present: false }
	| { readonly present: true; readonly identity: FileIdentity; readonly regular: boolean; readonly size: number };

export function nameState(file: string): NameState | NsRefusal {
	let stat: fs.BigIntStats | undefined;
	try {
		stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	} catch (error) {
		return ioRefusal(file, error);
	}
	if (!stat) return { present: false };
	return { present: true, identity: identityOfStat(stat), regular: stat.isFile(), size: Number(stat.size) };
}

export function needsRecovery(file: string, reason: string, evidence: readonly string[]): NsRefusal {
	return { kind: "needs-recovery", path: file, reason, evidence };
}

/** The slot and decision record of `family` under a covering token; `undefined` when the slot was never allocated. */
export function decisionUnderGate(
	gates: GateToken,
	family: FamilyRef,
): { readonly slot: SlotRecord; readonly record: DecisionRecord } | undefined | NsRefusal {
	const domain = domainUnderGate(gates, family);
	const slot = domain.slots.get(family.slotKey);
	if (!slot) return undefined;
	const record = readDecision(domain, slot);
	return isRefusal(record) ? record : { slot, record };
}

/** The binding receipt of an active record whose installation is at `family`'s name. */
export function bindingReceiptOf(family: FamilyRef, record: DecisionRecord): BindingReceipt {
	const { installation, incarnation, version, sessionId } = record;
	if (!installation || !incarnation || !version || sessionId === undefined) {
		throw new JournalNsUsageError("a binding receipt needs an installed record");
	}
	return {
		__brand: "BindingReceipt",
		family,
		sessionId,
		incarnation,
		installation: installation.id,
		identity: installation.identity,
		version,
		decisionRevision: record.revision,
	};
}

/**
 * The body a settled create intent leaves: its installation in its incarnation; the intent, a settled backup recovery
 * and the previous incarnation's retirement cleared. A move's sealed snapshot settles read-only: only the move's
 * `destination-active` commit makes it the writable binding (design M.2).
 */
export function settledBody(record: DecisionRecord, intent: CreateIntent): DecisionBody {
	const { intent: _intent, recovery: _recovery, retired: _retired, move, ...rest } = bodyOf(record);
	const moved = intent.installation.reason === "move";
	const writable = intent.installation.kind === "journal" && !moved;
	return {
		...rest,
		// A move record belongs to the incarnation it moved: only the move's own snapshot keeps its reservation.
		...(moved && move ? { move } : {}),
		disposition: writable ? "active" : "read-only",
		sessionId: intent.sessionId,
		incarnation: intent.incarnation,
		installation: intent.installation,
		version: intent.installation.proof,
	};
}

/** The body a cancelled create intent returns to: everything it held before, at its previous disposition. */
export function cancelledBody(record: DecisionRecord, intent: CreateIntent): DecisionBody {
	const { intent: _intent, ...rest } = bodyOf(record);
	return { ...rest, disposition: intent.previous };
}

/** A candidate file pinned under the gate, whose bytes are proved outside it. */
export interface PinnedCandidate {
	readonly kind: "pinned";
	readonly fd: number;
	readonly identity: FileIdentity;
	readonly length: number;
	readonly decisionId: string;
	readonly revision: number;
	/** What its proof settles: a create intent (the default) or a pending write. */
	readonly purpose?: "create" | "write";
}

/** Open the file at `file` read-only without following a final link; it must be `identity` and `length` long. */
export function pinCandidate(
	file: string,
	identity: FileIdentity,
	length: number,
	record: DecisionRecord,
): PinnedCandidate | NsRefusal {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return ioRefusal(file, error);
	}
	const stat = fs.fstatSync(fd, { bigint: true });
	if (!sameIdentity(identityOfStat(stat), identity) || Number(stat.size) !== length) {
		fs.closeSync(fd);
		return { kind: "changed", path: file, reason: "the file changed while it was pinned" };
	}
	return { kind: "pinned", fd, identity, length, decisionId: record.decisionId, revision: record.revision };
}

/** The proof of a pinned candidate at `file`, streamed outside every gate; a failed or short read is its refusal. */
export function proveCandidate(pinned: PinnedCandidate, file: string): Promise<ByteProof | NsRefusal> {
	return proofOrRefusal(pinned.fd, pinned.length, file);
}

/** Under the gate again: the record and the name are still what was pinned. */
export function revalidatePinned(
	gates: GateToken,
	family: FamilyRef,
	pinned: PinnedCandidate,
): { readonly slot: SlotRecord; readonly record: DecisionRecord } | NsRefusal {
	const found = decisionUnderGate(gates, family);
	if (found === undefined) return needsRecovery(family.path, "the slot's allocation disappeared", [family.path]);
	if (isRefusal(found)) return found;
	const { record } = found;
	if (record.decisionId !== pinned.decisionId || record.revision !== pinned.revision) {
		return { kind: "changed", path: family.path, reason: "decision-moved: the record changed during the proof" };
	}
	const name = nameState(family.path);
	if (isRefusal(name)) return name;
	if (!name.present || !sameIdentity(name.identity, pinned.identity)) {
		return { kind: "changed", path: family.path, reason: "the name changed during the proof" };
	}
	return found;
}

/**
 * One step of W1.5 for a create-pending record under the gate: an absent name cancels the intent to its previous
 * disposition (the publication did not take effect); the intent's exact successor file at the name is pinned for its
 * proof; any other file is left untouched and reported.
 */
export function stepPendingCreate(
	gates: GateToken,
	family: FamilyRef,
	slot: SlotRecord,
	record: DecisionRecord,
): { readonly kind: "cancelled"; readonly record: DecisionRecord } | PinnedCandidate | NsRefusal {
	const intent = record.intent;
	if (!intent) throw new JournalNsUsageError("stepPendingCreate needs a create-pending record");
	const name = nameState(family.path);
	if (isRefusal(name)) return name;
	const domain = domainUnderGate(gates, family);
	if (!name.present) {
		const cancelled = writeDecision(domain, slot, record, cancelledBody(record, intent), intent.operationId);
		return isRefusal(cancelled) ? cancelled : { kind: "cancelled", record: cancelled };
	}
	const expected = intent.installation;
	if (!name.regular || !sameIdentity(name.identity, expected.identity) || name.size !== expected.proof.length) {
		return needsRecovery(family.path, "another file holds the name of an unsettled publication", [
			family.path,
			decisionPath(domain.dir, slot),
		]);
	}
	return pinCandidate(family.path, expected.identity, expected.proof.length, record);
}

/** Settle a pinned create candidate whose streamed proof is `proof`; a different digest blocks with the evidence. */
export function settlePinnedCreate(
	gates: GateToken,
	family: FamilyRef,
	pinned: PinnedCandidate,
	proof: ByteProof | NsRefusal,
): DecisionRecord | NsRefusal {
	const found = revalidatePinned(gates, family, pinned);
	if (isRefusal(found)) return found;
	const { slot, record } = found;
	const intent = record.intent;
	const domain = domainUnderGate(gates, family);
	const evidence = [family.path, decisionPath(domain.dir, slot)];
	if (isRefusal(proof)) {
		const why = `the file at the name has the successor's identity, but its bytes could not be read (${describeRefusal(proof)})`;
		return needsRecovery(family.path, why, evidence);
	}
	if (!intent || !sameProof(proof, intent.installation.proof)) {
		return needsRecovery(
			family.path,
			"the file at the name has the successor's identity but not its bytes",
			evidence,
		);
	}
	return writeDecision(domain, slot, record, settledBody(record, intent), intent.operationId);
}

/** The body a settled write intent leaves: its successor version (and, for a replacement, its installation). */
export function settledWriteBody(record: DecisionRecord, write: WriteIntent): DecisionBody {
	const { write: _write, ...rest } = bodyOf(record);
	if (write.kind === "replace" && write.installation) {
		return { ...rest, installation: write.installation, version: write.successor };
	}
	return { ...rest, version: write.successor };
}

/** The body a cancelled write intent returns to: the record as it was before the intent. */
export function clearedWriteBody(record: DecisionRecord): DecisionBody {
	const { write: _write, ...rest } = bodyOf(record);
	return rest;
}

/**
 * One step of W1.5 for an active record with a pending write (an append, a title edit or a replacement) under the
 * gate: the file at the name, when it is the installation's or the successor's and has either candidate's length, is
 * pinned for its proof; anything else is left untouched and reported (a short or uncertain write stays pending).
 */
export function stepPendingWrite(
	gates: GateToken,
	family: FamilyRef,
	slot: SlotRecord,
	record: DecisionRecord,
): PinnedCandidate | NsRefusal {
	const write = record.write;
	if (!write) throw new JournalNsUsageError("stepPendingWrite needs a record with a pending write");
	const evidence = [family.path, decisionPath(domainUnderGate(gates, family).dir, slot)];
	const name = nameState(family.path);
	if (isRefusal(name)) return name;
	if (!name.present || !name.regular) {
		return needsRecovery(family.path, `the journal of a pending ${write.kind} is absent`, evidence);
	}
	const installed = record.installation!;
	const successor = write.installation;
	const known =
		sameIdentity(name.identity, installed.identity) ||
		(successor !== undefined && sameIdentity(name.identity, successor.identity));
	if (!known) return needsRecovery(family.path, `another file holds the name of a pending ${write.kind}`, evidence);
	if (name.size !== write.predecessor.length && name.size !== write.successor.length) {
		return needsRecovery(
			family.path,
			`the ${write.kind} stays pending: the file is neither its predecessor nor its successor`,
			evidence,
		);
	}
	const pinned = pinCandidate(family.path, name.identity, name.size, record);
	return isRefusal(pinned) ? pinned : { ...pinned, purpose: "write" };
}

/**
 * Settle or cancel a pending write from its pinned file's streamed proof: the successor's bytes (in the successor's
 * file) settle it, the predecessor's bytes (in the installed file) cancel it, anything else blocks with the evidence.
 */
export function settlePinnedWrite(
	gates: GateToken,
	family: FamilyRef,
	pinned: PinnedCandidate,
	proof: ByteProof | NsRefusal,
): DecisionRecord | NsRefusal {
	const found = revalidatePinned(gates, family, pinned);
	if (isRefusal(found)) return found;
	const { slot, record } = found;
	const write = record.write;
	const domain = domainUnderGate(gates, family);
	const evidence = [family.path, decisionPath(domain.dir, slot)];
	if (isRefusal(proof)) {
		return needsRecovery(
			family.path,
			`the pending write's file could not be proved (${describeRefusal(proof)})`,
			evidence,
		);
	}
	if (!write) return needsRecovery(family.path, "the pending write's file could not be proved", evidence);
	const installed = record.installation!.identity;
	const successorFile = write.installation?.identity ?? installed;
	if (sameProof(proof, write.successor) && sameIdentity(pinned.identity, successorFile)) {
		return writeDecision(domain, slot, record, settledWriteBody(record, write), write.operationId);
	}
	if (sameProof(proof, write.predecessor) && sameIdentity(pinned.identity, installed)) {
		return writeDecision(domain, slot, record, clearedWriteBody(record), write.operationId);
	}
	return needsRecovery(
		family.path,
		`the ${write.kind} stays pending: the file's bytes are neither its predecessor nor its successor`,
		evidence,
	);
}

/** The resolution an installed or vacant record gives, under the gate. */
function settledResolution(
	family: FamilyRef,
	record: DecisionRecord,
	slot: SlotRecord,
	dir: string,
): BindingResolution {
	const name = nameState(family.path);
	if (isRefusal(name)) return name;
	const evidence = [family.path, decisionPath(dir, slot)];
	const move = record.move;
	const installed = record.disposition === "active" || record.disposition === "read-only";
	const ownIncarnation = move?.source.incarnation === record.incarnation;
	if (installed && ownIncarnation && move?.role === "source" && move.phase === "destination-active") {
		// The committed move made the destination authoritative: the source name is a read-only snapshot (design M.3).
		if (name.present && sameIdentity(name.identity, record.installation!.identity)) {
			return { kind: "read-only", why: "source-retained", path: family.path };
		}
	}
	switch (record.disposition) {
		case "vacant":
		case "retired": {
			if (name.present) return needsRecovery(family.path, "an unexplained file occupies a vacant slot", evidence);
			if (record.disposition === "vacant") return { kind: "vacant", why: "never-bound" };
			return { kind: "vacant", why: "retired", retired: record.retired };
		}
		case "active":
		case "read-only": {
			const installation = record.installation!;
			if (!name.present) {
				return needsRecovery(
					family.path,
					"an installed slot's file is absent without a retirement intent",
					evidence,
				);
			}
			if (!sameIdentity(name.identity, installation.identity)) {
				return needsRecovery(family.path, "another file holds an installed slot's name", evidence);
			}
			if (record.disposition === "read-only")
				return { kind: "read-only", why: "published-read-only", path: family.path };
			return { kind: "active", receipt: bindingReceiptOf(family, record) };
		}
		case "retire-pending":
			return needsRecovery(family.path, "a retirement is pending; the retirement's recovery settles it", evidence);
		case "recovery-pending":
			return needsRecovery(family.path, "a backup recovery is pending; only its publication settles it", evidence);
		case "create-pending":
			throw new JournalNsUsageError("a create-pending record is resolved before it is reported");
	}
}

/** The gates a pending retirement's evidence needs beyond the slot's own. */
interface Widen {
	readonly kind: "widen";
	readonly targets: readonly FamilyRef[];
}

/**
 * W2.3 under the gate: the recorded file still at the name means the unlink did not take effect, so the intent is
 * cancelled by revision check and the previous disposition kept; an absent name with its evidence still holding
 * finalizes `retired` without another unlink; anything else is `needs-recovery` and nothing changes.
 */
function stepPendingRetire(
	gates: GateToken,
	family: FamilyRef,
	slot: SlotRecord,
	record: DecisionRecord,
): BindingResolution | Widen {
	const domain = domainUnderGate(gates, family);
	const evidence = [family.path, decisionPath(domain.dir, slot)];
	const retired = record.retired;
	const installed = record.installation;
	if (!retired || !installed) return needsRecovery(family.path, "a pending retirement names no retirement", evidence);
	const name = nameState(family.path);
	if (isRefusal(name)) return name;
	if (name.present) {
		if (!name.regular || !sameIdentity(name.identity, installed.identity)) {
			return needsRecovery(family.path, "another file holds the name of a pending retirement", evidence);
		}
		const body = { ...bodyOf(record), disposition: retiredFrom(record), retired: undefined };
		const cancelled = writeDecision(domain, slot, record, body, retired.operationId);
		return isRefusal(cancelled) ? cancelled : settledResolution(family, cancelled, slot, domain.dir);
	}
	const move = record.move;
	if (retired.reason === "move-cleanup" && !(move?.role === "source" && move.phase === "destination-active")) {
		return needsRecovery(family.path, "a pending move cleanup names no committed move", evidence);
	}
	if (retired.reason === "archive") {
		const copy = retired.archive;
		if (!copy) {
			return needsRecovery(family.path, "the archive copy of a pending retirement cannot be resolved", evidence);
		}
		const archive = resolveFamily(copy.path, "mutate");
		if (isRefusal(archive)) {
			const why = `the archive copy of a pending retirement cannot be resolved (${describeRefusal(archive)})`;
			return needsRecovery(family.path, why, evidence);
		}
		if (!gateCovers(gates, archive)) return { kind: "widen", targets: [archive] };
		const found = decisionUnderGate(gates, archive);
		if (isRefusal(found)) {
			const why = `the record of the archive copy that justified the retirement cannot be read (${describeRefusal(found)})`;
			return needsRecovery(family.path, why, evidence);
		}
		const at = nameState(copy.path);
		if (isRefusal(at)) {
			const why = `the archive copy that justified the retirement cannot be read (${describeRefusal(at)})`;
			return needsRecovery(family.path, why, evidence);
		}
		const kept = found?.record.installation;
		const holds =
			kept !== undefined && kept.id === copy.installation && at.present && sameIdentity(at.identity, kept.identity);
		if (!holds) {
			return needsRecovery(family.path, "the archive copy that justified the retirement no longer holds", evidence);
		}
	}
	const settled = writeDecision(
		domain,
		slot,
		record,
		{ ...bodyOf(record), disposition: "retired" },
		retired.operationId,
	);
	return isRefusal(settled) ? settled : settledResolution(family, settled, slot, domain.dir);
}

/**
 * A move's record on a destination slot (design M.3 recovery). A reservation whose move never published (vacant or
 * retired, the name absent) and whose slot lease is free is cleared; a held lease is the live move (`busy`). A sealed
 * snapshot of a move whose source record committed `destination-active` (the source record is the commit point) is
 * rolled forward to the active destination binding, under the source's gate too. A source that cannot be resolved or
 * read decides nothing, so the snapshot is `needs-recovery` naming the error, never a plain read-only copy.
 * `undefined`: nothing to resolve.
 */
function stepMoveDestination(
	gates: GateToken,
	family: FamilyRef,
	slot: SlotRecord,
	record: DecisionRecord,
): BindingResolution | Widen | undefined {
	const move = record.move;
	if (move?.role !== "destination" || move.phase !== "prepared") return undefined;
	const domain = domainUnderGate(gates, family);
	if (record.disposition === "vacant" || record.disposition === "retired") {
		const name = nameState(family.path);
		if (isRefusal(name)) return name;
		if (name.present) return undefined;
		if (probeSlotLease(domain, slot) !== "free") return { kind: "busy", path: family.path };
		const { move: _move, ...rest } = bodyOf(record);
		const cleared = writeDecision(domain, slot, record, rest, move.operationId);
		return isRefusal(cleared) ? cleared : settledResolution(family, cleared, slot, domain.dir);
	}
	if (record.disposition !== "read-only") return undefined;
	const evidence = [family.path, move.source.path];
	const source = resolveFamily(move.source.path, "mutate");
	if (isRefusal(source)) {
		const why = `the source of the move that published this snapshot cannot be resolved (${describeRefusal(source)})`;
		return needsRecovery(family.path, why, evidence);
	}
	if (!gateCovers(gates, source)) return { kind: "widen", targets: [source] };
	const found = decisionUnderGate(gates, source);
	if (isRefusal(found)) {
		const why = `the source record of the move that published this snapshot cannot be read (${describeRefusal(found)})`;
		return needsRecovery(family.path, why, evidence);
	}
	const committed =
		found !== undefined &&
		found.record.move?.operationId === move.operationId &&
		found.record.move.role === "source" &&
		found.record.move.phase === "destination-active";
	if (!committed) return undefined;
	if (probeSlotLease(domain, slot) !== "free") return { kind: "busy", path: family.path };
	const body = {
		...bodyOf(record),
		disposition: "active" as const,
		move: { ...move, phase: "destination-active" as const },
	};
	const rolled = writeDecision(domain, slot, record, body, move.operationId);
	return isRefusal(rolled) ? rolled : settledResolution(family, rolled, slot, domain.dir);
}

/** `moved`: the record carried a move record, whose committed tree ledger half `resolveBinding` settles. */
type LookupStep =
	| { readonly kind: "done"; readonly resolution: BindingResolution; readonly moved?: boolean }
	| Widen
	| PinnedCandidate;

function lookupUnderGate(gates: GateToken, family: FamilyRef): LookupStep {
	const done = (resolution: BindingResolution): LookupStep => ({ kind: "done", resolution });
	const found = decisionUnderGate(gates, family);
	if (isRefusal(found)) return done(found);
	if (found === undefined) {
		const name = nameState(family.path);
		if (isRefusal(name)) return done(name);
		if (!name.present) return done({ kind: "vacant", why: "never-bound" });
		return done(needsRecovery(family.path, "a file outside the inventory has no installation record", [family.path]));
	}
	const { slot, record } = found;
	const dir = domainUnderGate(gates, family).dir;
	const settled = (resolution: BindingResolution): LookupStep =>
		record.move ? { kind: "done", resolution, moved: true } : done(resolution);
	if (record.write) {
		const pinned = stepPendingWrite(gates, family, slot, record);
		return isRefusal(pinned) ? done(pinned) : pinned;
	}
	if (record.disposition === "retire-pending") {
		const step = stepPendingRetire(gates, family, slot, record);
		return !isRefusal(step) && step.kind === "widen" ? step : settled(step);
	}
	if (record.disposition !== "create-pending") {
		const moved = stepMoveDestination(gates, family, slot, record);
		if (moved !== undefined && !isRefusal(moved) && moved.kind === "widen") return moved;
		return settled(moved ?? settledResolution(family, record, slot, dir));
	}
	const step = stepPendingCreate(gates, family, slot, record);
	if (isRefusal(step)) return done(step);
	if (step.kind === "pinned") return step;
	return settled(settledResolution(family, step.record, slot, dir));
}

/**
 * A slot that carries a committed move (design M.3, L Follow; D.9): the tree ledger's half of the move (the prepared
 * rebind and the root's tree record) is settled from the move record before the binding is reported. While it cannot
 * be settled, the slot stays pending (`needs-recovery`), so the moved root and its old tree record never answer as two
 * owners.
 */
async function afterCommittedMove(family: FamilyRef, resolution: BindingResolution): Promise<BindingResolution> {
	if (isRefusal(resolution)) return resolution;
	const current = await withGatesRetrying([family], gates => decisionUnderGate(gates, family));
	if (current !== undefined && "kind" in current) {
		const why = `the record could not be read again to settle a committed move's tree ledger handoff (${describeRefusal(current)})`;
		return needsRecovery(family.path, why, [family.path]);
	}
	const move = current?.record.move;
	if (move?.phase !== "destination-active") return resolution;
	const owed = await settleCommittedMove(move);
	if (!owed) return resolution;
	const reason = `the committed move ${move.operationId} still owes its tree ledger handoff: ${owed}`;
	return needsRecovery(family.path, reason, [move.source.path, move.destination.path]);
}

/** An answer the gate could not determine is never read as vacant: it blocks with its reason. */
export function unknownAsRecovery(value: Unknown, file: string): NsRefusal {
	return needsRecovery(file, value.reason, [file]);
}

/**
 * Authoritative restart lookup (W1.5). Resolves a pending create first: an absent name cancels it; the intent's exact
 * file has its proof streamed outside the gate and settles when the digest matches; any other file is reported
 * `needs-recovery` and left untouched. A pending write (append, title edit, replacement) settles when the file holds
 * its successor's exact bytes and is cancelled when it holds its predecessor's. A pending retirement (W2.3) is cancelled
 * while its exact file is still at the name and finalized when the name is absent and its evidence holds (an archive
 * retirement's copy is checked under its own gate too).
 */
export async function resolveBinding(family: FamilyRef): Promise<BindingResolution> {
	let step = await withGatesRetrying([family], gates => lookupUnderGate(gates, family));
	if (!isRefusal(step) && step.kind === "widen") {
		const targets = [family, ...step.targets];
		step = await withGatesRetrying(targets, gates => lookupUnderGate(gates, family));
		if (!isRefusal(step) && step.kind === "widen") {
			return needsRecovery(family.path, "the evidence of a pending retirement moved while it was checked", [
				family.path,
			]);
		}
	}
	if (isRefusal(step)) return step;
	if (step.kind === "unknown") return unknownAsRecovery(step, family.path);
	if (step.kind === "done") return step.moved ? afterCommittedMove(family, step.resolution) : step.resolution;
	try {
		const proof = await proveCandidate(step, family.path);
		const settled = await withGatesRetrying([family], (gates): BindingResolution => {
			const record =
				step.purpose === "write"
					? settlePinnedWrite(gates, family, step, proof)
					: settlePinnedCreate(gates, family, step, proof);
			if (isRefusal(record)) return record;
			const domain = domainUnderGate(gates, family);
			return settledResolution(family, record, domain.slots.get(family.slotKey)!, domain.dir);
		});
		return settled.kind === "unknown" ? unknownAsRecovery(settled, family.path) : settled;
	} finally {
		fs.closeSync(step.fd);
	}
}

/** `next` as a decision body, or what is wrong with it. */
function successorBody(next: unknown, current: DecisionRecord): DecisionBody | string {
	if (typeof next !== "object" || next === null || !("disposition" in next))
		return "the successor is not a decision body";
	const keys = ["disposition", "sessionId", "incarnation", "installation", "version", "intent", "retired", "recovery"];
	const body: Record<string, unknown> = {};
	for (const key of keys) {
		if (key in next) body[key] = Reflect.get(next, key);
	}
	// A tree mark is written and cleared only by the tree intent writer: an update keeps the current one.
	if (current.pendingTreeIntent) body.pendingTreeIntent = current.pendingTreeIntent;
	// A move record is written and cleared only by the move module: an update keeps the current one.
	if (current.move) body.move = current.move;
	// The capability state is written only by the tree ledger's guarded commits (L1): an update keeps it.
	if (current.capability) body.capability = current.capability;
	const candidate = body as unknown as DecisionBody;
	return bodyProblem(candidate) ?? candidate;
}

/**
 * Revision-checked atomic replacement of the decision record (W1.3) under a token covering `family`. The record ID,
 * revision and disposition must equal `expect`; otherwise `changed` and nothing is written. A lost acknowledgement
 * is resolved by reading the committed operation: when the record is already this operation's successor of
 * `expect`, the call returns that commit and writes nothing.
 */
export function updateBindingDecision(
	gates: GateToken,
	family: FamilyRef,
	expect: DecisionExpectation,
	next: unknown,
	operationId: string,
): { readonly kind: "committed"; readonly revision: number } | NsRefusal {
	if (!gateCovers(gates, family)) throw new JournalNsUsageError(`the gate token does not cover ${family.path}`);
	const found = decisionUnderGate(gates, family);
	if (found === undefined) return { kind: "changed", path: family.path, reason: "the slot was never allocated" };
	if (isRefusal(found)) return found;
	const { slot, record } = found;
	const file = decisionPath(domainUnderGate(gates, family).dir, slot);
	if (
		record.decisionId === expect.decisionId &&
		record.operationId === operationId &&
		record.revision === expect.revision + 1
	) {
		return { kind: "committed", revision: record.revision };
	}
	if (
		record.decisionId !== expect.decisionId ||
		record.revision !== expect.revision ||
		record.disposition !== expect.disposition
	) {
		const reason = `decision-moved: the record is ${record.decisionId} at revision ${record.revision} (${record.disposition})`;
		return { kind: "changed", path: file, reason };
	}
	const body = successorBody(next, record);
	if (typeof body === "string") return { kind: "changed", path: file, reason: body };
	const written = writeDecision(
		domainUnderGate(gates, family),
		slot,
		record,
		body,
		operationId,
		journalNsHooks().afterDecisionCommit,
	);
	return isRefusal(written) ? written : { kind: "committed", revision: written.revision };
}

/**
 * The tree intent writer's mark on a child slot's record (D.6 "Multi-scope commits", step 3), revision-checked under
 * a token covering the child. Internal: Task 10's intent writer, which also clears it, and the rows call it.
 */
export function writeSlotMark(
	gates: GateToken,
	family: FamilyRef,
	revision: number,
	mark: SlotMark,
): DecisionRecord | NsRefusal {
	if (!gateCovers(gates, family)) throw new JournalNsUsageError(`the gate token does not cover ${family.path}`);
	const found = decisionUnderGate(gates, family);
	if (found === undefined) return { kind: "changed", path: family.path, reason: "a mark needs an existing record" };
	if (isRefusal(found)) return found;
	const { slot, record } = found;
	if (record.revision !== revision) {
		return { kind: "changed", path: family.path, reason: `decision-moved: the record is at ${record.revision}` };
	}
	const body: DecisionBody = { ...bodyOf(record), pendingTreeIntent: mark };
	return writeDecision(domainUnderGate(gates, family), slot, record, body, mark.operationId);
}
