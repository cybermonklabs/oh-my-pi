/**
 * W2 retirement and D's selection (module half): a live name ends only through `retire-pending` (revision-checked) →
 * recheck of the exact file under the gate → unlink of that name alone → `retired`. The retirement keeps the retired
 * incarnation, its installation and its reason in the protected record; a later publication at the slot takes a fresh
 * incarnation. Archive retirement keeps the root until every required child copy is verified (design G).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type BindingReceipt, decisionUnderGate, nameState, needsRecovery, resolveBinding } from "./decision";
import {
	bodyOf,
	type DecisionRecord,
	decisionPath,
	type InstallationSource,
	isCommittedMoveSource,
	newId,
	readDecision,
	refusedWriteReason,
	type RetireRecord,
	retiredFrom,
	writeDecision,
} from "./decision-record";
import { fsyncDirectory, sameIdentity } from "./domain";
import { describeRefusal, errorCode, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import {
	domainUnderGate,
	type FamilyRef,
	type GateTarget,
	type GateToken,
	gateCovers,
	resolveDirectory,
	resolveFamily,
} from "./gates";
import { journalNsHooks } from "./hooks";
import { classifyNameUnder, slotKeyFor } from "./names";
import { type FileIdentity, journalNsNative } from "./native";
import { sameProof } from "./proof";
import type { PublishReceipt } from "./publish";
import { treeRetireRefusal } from "./tree/ops";
import {
	liveWriterState,
	prepareWriterBinding,
	releaseWriter,
	revalidateWrite,
	routeTargets,
	type WriterBinding,
	type WriterState,
} from "./writer";

export interface DeleteSelection {
	readonly __brand: "DeleteSelection";
	readonly receipt: BindingReceipt;
}

export type RetireReason =
	| { readonly kind: "archive"; readonly archive: PublishReceipt; readonly children: readonly PublishReceipt[] }
	| { readonly kind: "move-cleanup"; readonly destination: BindingReceipt }
	| { readonly kind: "delete"; readonly selection: DeleteSelection }
	| { readonly kind: "replica-expiry"; readonly selection: DeleteSelection };

const selections = new WeakSet<DeleteSelection>();

function changed(file: string, reason: string): NsRefusal {
	return { kind: "changed", path: file, reason };
}

function usage(message: string): JournalNsUsageError {
	return new JournalNsUsageError(message);
}

function requireCovered(gates: GateToken, target: GateTarget, what: string): void {
	if (!gateCovers(gates, target)) throw usage(`the gate token does not cover ${what}`);
}

/**
 * Pins and binds the exact selected incarnation and version at selection time: the journal's streamed proof must be
 * its record's confirmed version and its header the selected session ID. Takes no lease.
 */
export async function selectForDelete(file: string, sessionId: string): Promise<DeleteSelection | NsRefusal> {
	const family = resolveFamily(file, "mutate");
	if (isRefusal(family)) return family;
	const prepared = await prepareWriterBinding({ path: family.path, sessionId, mode: "maintenance" });
	if (isRefusal(prepared)) return prepared;
	let receipt: BindingReceipt;
	try {
		const resolution = await resolveBinding(family);
		if (isRefusal(resolution)) return resolution;
		if (resolution.kind !== "active") return changed(family.path, `the selected journal is ${resolution.kind}`);
		receipt = resolution.receipt;
	} finally {
		prepared.release();
	}
	if (receipt.decisionRevision !== prepared.decisionRevision || !sameProof(receipt.version, prepared.version)) {
		return changed(family.path, "the journal changed while it was selected");
	}
	const selection: DeleteSelection = Object.freeze({ __brand: "DeleteSelection", receipt });
	selections.add(selection);
	return selection;
}

/** The source a copy was made from, as its decision record names it. */
function sourceOf(record: DecisionRecord): InstallationSource | undefined {
	if (!record.incarnation || !record.installation || !record.version) return undefined;
	return {
		slotKey: record.slotKey,
		incarnation: record.incarnation,
		installation: record.installation.id,
		version: record.version,
	};
}

function sameSource(a: InstallationSource | undefined, b: InstallationSource): boolean {
	return (
		a !== undefined &&
		a.slotKey === b.slotKey &&
		a.incarnation === b.incarnation &&
		a.installation === b.installation &&
		sameProof(a.version, b.version)
	);
}

/**
 * Under covering gates: the copy `receipt` names still holds its identity and installation record, was made from
 * `source`, and (a member copy) sits in `artifact` with `destination` as its recorded archive. Returns the refusal
 * reason, or `undefined` when the copy holds.
 */
function copyProblem(
	gates: GateToken,
	receipt: PublishReceipt,
	source: InstallationSource,
	member: { readonly artifact: string; readonly destination: PublishReceipt } | undefined,
): string | undefined {
	const family = resolveFamily(receipt.path, "read");
	if (isRefusal(family)) return `child-not-archived: ${receipt.path} (${describeRefusal(family)})`;
	requireCovered(gates, family, receipt.path);
	const found = decisionUnderGate(gates, family);
	if (found === undefined) return `child-not-archived: ${receipt.path} has no installation record`;
	if (isRefusal(found)) {
		return `child-not-archived: ${receipt.path}: its decision record cannot be read (${describeRefusal(found)})`;
	}
	const installed = found.record.installation;
	const name = nameState(receipt.path);
	if (isRefusal(name)) return `child-not-archived: ${receipt.path} cannot be read (${describeRefusal(name)})`;
	if (!name.present || !installed || installed.id !== receipt.installation) {
		return `child-not-archived: ${receipt.path} no longer holds the receipt's installation`;
	}
	if (!sameIdentity(name.identity, installed.identity) || !sameIdentity(name.identity, receipt.identity)) {
		return `child-not-archived: ${receipt.path} was replaced since its receipt`;
	}
	if (!sameSource(installed.source, source)) return `source-moved: ${receipt.path} is a copy of another version`;
	if (member) {
		const dir = journalNsNative().identity(member.artifact, true);
		const recorded = installed.destination;
		const placed =
			dir !== null &&
			dir.kind === "directory" &&
			sameIdentity(dir, family.dirIdentity) &&
			recorded !== undefined &&
			recorded.path === member.destination.path &&
			recorded.installation === member.destination.installation;
		if (!placed) return `child-not-archived: ${receipt.path} is not under the archive's artifact directory`;
	}
	return undefined;
}

/** The artifact directory of a family's name (`<dir>/<stem>`). */
function artifactOf(family: FamilyRef): string {
	return path.join(family.dir, family.stem);
}

/**
 * Archive completeness (Part D RetireReason `archive`): the children come from the artifact directory's allocation
 * log and decision records, not from a name listing; the listing is then reconciled with those records.
 */
function childrenProblem(
	gates: GateToken,
	family: FamilyRef,
	archive: PublishReceipt,
	children: readonly PublishReceipt[],
): NsRefusal | undefined {
	const artifact = artifactOf(family);
	const found = journalNsNative().identity(artifact, false);
	if (!found || found.kind !== "directory") return undefined;
	const archiveFamily = resolveFamily(archive.path, "read");
	if (isRefusal(archiveFamily)) return archiveFamily;
	const member = { artifact: artifactOf(archiveFamily), destination: archive };
	const ref = resolveDirectory(artifact, "mutate");
	let entries: string[];
	try {
		entries = fs.readdirSync(artifact);
	} catch (error) {
		return needsRecovery(artifact, `the artifact directory cannot be listed (${errorCode(error) ?? "error"})`, [
			artifact,
		]);
	}
	if (isRefusal(ref) || ref.gateOnly) {
		// No registry (an uninitialized directory, gate-only under a ready domain): any journal in it has no record that
		// could prove its version or its copy, and its ordinary output is no child. A directory that cannot be resolved
		// at all says why.
		if (!isRefusal(ref)) requireCovered(gates, ref, artifact);
		const raw = entries.filter(name => classifyNameUnder(name, "exact", []).kind === "journal").sort();
		if (raw.length === 0) return undefined;
		const why = isRefusal(ref) ? ` (${describeRefusal(ref)})` : "";
		return changed(family.path, `child-unverified: ${path.join(artifact, raw[0]!)}${why}`);
	}
	requireCovered(gates, ref, artifact);
	const domain = domainUnderGate(gates, ref);
	for (const slot of [...domain.slots.values()].sort((a, b) => a.seq - b.seq)) {
		const record = readDecision(domain, slot);
		const evidence = [artifact, decisionPath(domain.dir, slot)];
		if (isRefusal(record)) {
			const why = `a child decision record is unreadable (${describeRefusal(record)})`;
			return needsRecovery(artifact, why, evidence);
		}
		if (record.installation && record.installation.kind !== "journal") continue;
		const entry = path.join(artifact, slot.slotKey);
		if (record.write || record.pendingTreeIntent)
			return needsRecovery(entry, "a child holds a pending intent", evidence);
		switch (record.disposition) {
			case "vacant":
				continue;
			case "active": {
				const source = sourceOf(record);
				const receipt = children.find(child => child.link?.sourceSlot === slot.slotKey);
				if (!source || !receipt) return changed(family.path, `child-not-archived: ${entry}`);
				const problem = copyProblem(gates, receipt, source, member);
				if (problem) return changed(family.path, problem);
				continue;
			}
			case "retired": {
				const retired = record.retired;
				if (retired?.reason !== "archive") continue;
				const copy = retired.archive;
				const receipt = children.find(
					child => child.path === copy?.path && child.installation === copy?.installation,
				);
				const source = sourceOf(record);
				if (!copy || !source || !receipt) return changed(family.path, `child-not-archived: ${entry}`);
				const problem = copyProblem(gates, receipt, source, member);
				if (problem) return changed(family.path, problem);
				continue;
			}
			default:
				return needsRecovery(entry, `a child is ${record.disposition}`, evidence);
		}
	}
	const { namePolicy, customJournals } = domain.registry;
	for (const name of entries.sort()) {
		if (classifyNameUnder(name, namePolicy, customJournals).kind !== "journal") continue;
		const entry = path.join(artifact, name);
		const key = slotKeyFor(name, namePolicy, entry);
		if (isRefusal(key)) return changed(family.path, `child-unverified: ${entry} (${describeRefusal(key)})`);
		const slot = domain.slots.get(key);
		const record = slot ? readDecision(domain, slot) : undefined;
		if (isRefusal(record)) return changed(family.path, `child-unverified: ${entry} (${describeRefusal(record)})`);
		if (!record || record.disposition !== "active") return changed(family.path, `child-unverified: ${entry}`);
	}
	return undefined;
}

/** The reason's authority, checked in the retirement's commit against the revalidated record. */
function reasonProblem(
	gates: GateToken,
	family: FamilyRef,
	record: DecisionRecord,
	identity: FileIdentity,
	reason: RetireReason,
): NsRefusal | undefined {
	switch (reason.kind) {
		case "delete":
		case "replica-expiry": {
			if (!selections.has(reason.selection))
				throw usage("a deletion takes a DeleteSelection that selectForDelete issued");
			const selected = reason.selection.receipt;
			const current =
				selected.family.slotKey === family.slotKey &&
				sameIdentity(selected.family.dirIdentity, family.dirIdentity) &&
				selected.incarnation === record.incarnation &&
				selected.installation === record.installation?.id &&
				sameIdentity(selected.identity, identity) &&
				sameProof(selected.version, record.version!);
			return current
				? undefined
				: changed(family.path, "the selection is stale: the journal changed after it was selected");
		}
		case "move-cleanup": {
			const destination = reason.destination;
			requireCovered(gates, destination.family, destination.family.path);
			// W2.1: the committed move of this incarnation to exactly this destination (the source record is the move's
			// commit point), then that move's verified destination publication, read under the held gates.
			const move = record.move;
			if (
				!move ||
				!isCommittedMoveSource(record) ||
				move.destination.slotKey !== destination.family.slotKey ||
				move.destination.path !== destination.family.path
			) {
				return changed(family.path, "no committed move of this journal names that destination");
			}
			const found = decisionUnderGate(gates, destination.family);
			if (found === undefined) return changed(family.path, "the move destination has no record");
			if (isRefusal(found)) {
				return changed(family.path, `the move destination's record cannot be read (${describeRefusal(found)})`);
			}
			const target = found.record;
			const name = nameState(destination.family.path);
			if (isRefusal(name))
				return changed(family.path, `the move destination cannot be read (${describeRefusal(name)})`);
			const verified =
				target.disposition === "active" &&
				target.move?.operationId === move.operationId &&
				target.move.role === "destination" &&
				target.move.phase === "destination-active" &&
				target.incarnation === destination.incarnation &&
				target.installation?.id === destination.installation &&
				target.sessionId === record.sessionId &&
				name.present &&
				sameIdentity(name.identity, target.installation.identity) &&
				sameIdentity(name.identity, destination.identity) &&
				!(
					found.slot.slotKey === family.slotKey && sameIdentity(destination.family.dirIdentity, family.dirIdentity)
				);
			return verified ? undefined : changed(family.path, "the move destination is not the committed active binding");
		}
		case "archive": {
			const { archive, children } = reason;
			const source = sourceOf(record);
			if (!source) return changed(family.path, "the journal has no confirmed version");
			const link = archive.link;
			if (!link || link.sourceSlot !== family.slotKey) return changed(family.path, `source-moved: ${archive.path}`);
			const problem = copyProblem(gates, archive, source, undefined);
			if (problem) return changed(family.path, problem);
			return childrenProblem(gates, family, archive, children);
		}
	}
}

/**
 * The W2 steps on a live binding's state, under covering gates: retire-pending (revision-checked) → recheck → unlink
 * only that name → retired. `unlinked` tells whether the name is gone (the binding then ends).
 */
function retireState(
	gates: GateToken,
	state: WriterState,
	reason: RetireReason,
): { readonly unlinked: boolean; readonly result: RetireRecord | NsRefusal } {
	const { family } = state.route;
	const refuse = (result: NsRefusal) => ({ unlinked: false, result });
	if (state.snapshots > 0) return refuse({ kind: "busy", path: family.path });
	const checked = revalidateWrite(gates, state, "retire");
	if (isRefusal(checked)) return refuse(checked);
	const { domain, slot, record, evidence } = checked;
	const refused = reasonProblem(gates, family, record, state.identity, reason);
	if (refused) return refuse(refused);
	const owed = treeRetireRefusal({ path: family.path, dir: family.dir, slotId: slot.slotId }, record, reason.kind);
	if (owed) return refuse(owed);
	const operationId = newId();
	const retired: RetireRecord = {
		incarnation: record.incarnation!,
		reason: reason.kind,
		operationId,
		...(reason.kind === "archive"
			? { archive: { path: reason.archive.path, installation: reason.archive.installation! } }
			: {}),
	};
	const pending = writeDecision(
		domain,
		slot,
		record,
		{ ...bodyOf(record), disposition: "retire-pending", retired },
		operationId,
	);
	if (isRefusal(pending)) return refuse(pending);
	journalNsHooks().afterRetireIntent?.(family.path);
	const name = nameState(family.path);
	if (isRefusal(name)) {
		const why = `the name of a pending retirement cannot be read (${describeRefusal(name)})`;
		return refuse(needsRecovery(family.path, why, evidence));
	}
	if (!name.present || !sameIdentity(name.identity, state.identity)) {
		return refuse(needsRecovery(family.path, "the name of a pending retirement holds another file", evidence));
	}
	try {
		journalNsHooks().retireUnlink?.(family.path);
		fs.unlinkSync(family.path);
		fsyncDirectory(family.dir);
	} catch (error) {
		// W2.3 at once: the exact file still at the name means the unlink did not take effect, so the intent is cancelled
		// to the previous disposition. An absent name means it did (a directory flush that failed after it, a retried
		// unlink's ENOENT): the retirement settles below. Another file, or a name that cannot be read, stays pending.
		const after = nameState(family.path);
		if (isRefusal(after)) {
			const why =
				`the name of a failed retirement cannot be read (${describeRefusal(after)}) ` +
				`after its unlink failed (${describeRefusal(ioRefusal(family.path, error))})`;
			return refuse(needsRecovery(family.path, why, evidence));
		}
		if (after.present) {
			const failed = ioRefusal(family.path, error);
			if (!after.regular || !sameIdentity(after.identity, state.identity)) {
				const why = `the name of a failed retirement holds another file after its unlink failed (${describeRefusal(failed)})`;
				return refuse(needsRecovery(family.path, why, evidence));
			}
			const cancelled = writeDecision(
				domain,
				slot,
				pending,
				{ ...bodyOf(pending), disposition: retiredFrom(pending), retired: undefined },
				operationId,
			);
			if (!isRefusal(cancelled)) return refuse(failed);
			// Both errors, with their codes: the unlink that failed and the cancellation that failed after it. The
			// record is read back: a cancellation installed before its flush failed is cancelled, not "not cancelled".
			const unlinkFailed = `its unlink failed (${describeRefusal(failed)})`;
			const why = refusedWriteReason(domain, slot, pending, operationId, cancelled, {
				subject: "the failed retirement",
				done: "cancelled",
				step: "cancellation",
				notInstalled: `the failed retirement was not cancelled (${describeRefusal(cancelled)}) after ${unlinkFailed}`,
				after: unlinkFailed,
			});
			return refuse(needsRecovery(family.path, why, evidence));
		}
	}
	journalNsHooks().afterRetireUnlink?.(family.path);
	const settled = writeDecision(
		domain,
		slot,
		pending,
		{ ...bodyOf(pending), disposition: "retired" },
		operationId,
		journalNsHooks().afterDecisionCommit,
	);
	if (isRefusal(settled)) {
		const why = refusedWriteReason(domain, slot, pending, operationId, settled, {
			subject: "the retirement",
			done: "settled",
			step: "settle",
			notInstalled: `the retirement is not settled (${describeRefusal(settled)})`,
		});
		return { unlinked: true, result: needsRecovery(family.path, why, evidence) };
	}
	return { unlinked: true, result: retired };
}

/**
 * W2.1-2.2: retire-pending (revision-checked) → recheck → unlink only that name → retired. Requires a writer in
 * "maintenance" mode (or the owner for its own move cleanup). Does not touch sidecars, children or directories. The
 * binding is released when the name is retired.
 */
export function retireOwned(gates: GateToken, writer: WriterBinding, reason: RetireReason): RetireRecord | NsRefusal {
	const state = liveWriterState(writer);
	if (isRefusal(state)) return state;
	const { family } = state.route;
	for (const target of routeTargets(state.route)) requireCovered(gates, target, `the route of ${family.path}`);
	if (writer.mode !== "maintenance" && reason.kind !== "move-cleanup") {
		throw usage("a retirement needs a maintenance binding (the owner retires only its own moved source)");
	}
	const { unlinked, result } = retireState(gates, state, reason);
	if (unlinked) releaseWriter(writer);
	return result;
}

/**
 * A move's source retirement (reason `move-cleanup`, design M.3) through the source binding's state, inside the
 * move's commit after `destination-active`; the move revokes the source binding afterwards.
 */
export function retireMovedSource(
	gates: GateToken,
	state: WriterState,
	destination: BindingReceipt,
): RetireRecord | NsRefusal {
	const { family } = state.route;
	for (const target of routeTargets(state.route)) requireCovered(gates, target, `the route of ${family.path}`);
	return retireState(gates, state, { kind: "move-cleanup", destination }).result;
}

/**
 * Removes the exact `lifecycle-mark` `mark` (by the identity read under the gate) of the journal `writer` binds
 * (owner or maintenance; the mark's stem names that journal). Creation is a `marker` publication.
 */
export function removeLifecycleMark(
	gates: GateToken,
	writer: WriterBinding,
	mark: FamilyRef,
): { readonly kind: "removed" } | { readonly kind: "absent" } | NsRefusal {
	if (mark.entry !== "lifecycle-mark") throw usage(`${mark.path} is not a lifecycle mark`);
	const state = liveWriterState(writer);
	if (isRefusal(state)) return state;
	const { family } = state.route;
	for (const target of routeTargets(state.route)) requireCovered(gates, target, `the route of ${family.path}`);
	requireCovered(gates, mark, mark.path);
	if (mark.stem !== family.stem || !sameIdentity(mark.dirIdentity, family.dirIdentity)) {
		return changed(mark.path, `the mark does not name ${family.path}`);
	}
	const checked = revalidateWrite(gates, state, "retire");
	if (isRefusal(checked)) return checked;
	const found = journalNsNative().identity(mark.path, false);
	if (!found) return { kind: "absent" };
	if (found.kind !== "file") return changed(mark.path, "the mark is not a regular file");
	try {
		const again = journalNsNative().identity(mark.path, false);
		if (!again || !sameIdentity(again, found)) return changed(mark.path, "the mark changed while it was removed");
		fs.unlinkSync(mark.path);
		fsyncDirectory(mark.dir);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { kind: "absent" };
		return ioRefusal(mark.path, error);
	}
	return { kind: "removed" };
}
