/**
 * Backup recovery, the module half of design B. A backup is promoted only by an authoritative record: an operator's
 * recovery record, written under the offline migration lock into the primary slot's decision record, names the
 * backup's path, identity and exact proof. Listing reports every candidate with its provenance; only a `recorded`
 * candidate may be published, as a copy through `publishAbsent` with reason "backup-recovery", and the backup is
 * kept. Identity and proof show which bytes a backup holds, never why the primary is absent.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { decisionUnderGate, nameState, unknownAsRecovery } from "./decision";
import {
	allocateSlot,
	bodyOf,
	type DecisionRecord,
	moveRedirectOf,
	newId,
	readDecision,
	writeDecision,
} from "./decision-record";
import { identityOfStat, O_NOFOLLOW, sameIdentity } from "./domain";
import { describeRefusal, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import { domainUnderGate, type FamilyRef, type GateToken, resolveFamily, withGatesRetrying } from "./gates";
import { asciiFold, classifyNameUnder } from "./names";
import type { FileIdentity } from "./native";
import { type ByteProof, proofOrRefusal, sameProof } from "./proof";
import type { BackupCandidate } from "./publish";
import { isLiveMigration, type OfflineMigration } from "./reservation";
import { probeSlotLease } from "./slots";

function changed(file: string, reason: string): NsRefusal {
	return { kind: "changed", path: file, reason };
}

/** A candidate file pinned under the gate, whose proof is streamed outside it. */
interface PinnedFile {
	readonly path: string;
	readonly fd: number;
	readonly identity: FileIdentity;
	readonly length: number;
}

/** Open `file` read-only without following a final link; it must be a regular file. */
function pinFile(file: string): PinnedFile | NsRefusal {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return ioRefusal(file, error);
	}
	const stat = fs.fstatSync(fd, { bigint: true });
	if (!stat.isFile()) {
		fs.closeSync(fd);
		return { kind: "unsupported", path: file, reason: "a backup is a regular file" };
	}
	return { path: file, fd, identity: identityOfStat(stat), length: Number(stat.size) };
}

/** The proof of a pinned candidate, streamed outside the gate; a failed or short read is its refusal. */
function proofOf(pinned: PinnedFile): Promise<ByteProof | NsRefusal> {
	return proofOrRefusal(pinned.fd, pinned.length, pinned.path);
}

/**
 * Under the primary's gate: the primary is absent and its slot lease is free. Returns the slot's decision record, or
 * `undefined` for a slot that was never allocated.
 */
function primaryUnderGate(gates: GateToken, family: FamilyRef): DecisionRecord | undefined | NsRefusal {
	const name = nameState(family.path);
	if (isRefusal(name)) return name;
	if (name.present) return { kind: "occupied", path: family.path };
	const found = decisionUnderGate(gates, family);
	if (found === undefined || isRefusal(found)) return found;
	const lease = probeSlotLease(domainUnderGate(gates, family), found.slot);
	if (lease === "held") return { kind: "busy", path: family.path };
	return found.record;
}

/**
 * The disposition check of a recovery: a slot retired for any reason is never resurrected, a slot that carries a move
 * redirect refuses (D.8: a committed move made another slot authoritative, or a prepared move reserved this one), and
 * a slot with an unresolved intent or a tree mark is resolved first. Returns the incarnation the recovery publishes
 * into, or `undefined` for a slot that takes a new one (`recovery-pending`).
 */
function recoveryIncarnation(family: FamilyRef, record: DecisionRecord): { incarnation?: string } | NsRefusal {
	if (record.pendingTreeIntent) return changed(family.path, "a tree intent is pending at this slot");
	if (record.write) return changed(family.path, `a ${record.write.kind} is pending at this slot`);
	const redirect = moveRedirectOf(record);
	if (redirect) return changed(family.path, `the slot carries a move redirect: ${redirect}; a backup never takes it`);
	switch (record.disposition) {
		case "vacant":
			return {};
		case "recovery-pending":
		case "active":
			return { incarnation: record.incarnation };
		case "retired":
			return changed(
				family.path,
				`the slot was retired (${record.retired?.reason ?? "unknown"}); a backup never resurrects it`,
			);
		default:
			return changed(family.path, `the slot is ${record.disposition}`);
	}
}

/** Under the primary's gate: the recovery record written into the slot (allocated when it never was). */
function recordUnderGate(
	gates: GateToken,
	family: FamilyRef,
	backup: PinnedFile,
	proof: ByteProof,
): { readonly kind: "recorded"; readonly operationId: string } | NsRefusal {
	const current = nameState(backup.path);
	if (isRefusal(current)) return current;
	if (!current.present || !current.regular || !sameIdentity(current.identity, backup.identity)) {
		return changed(backup.path, "the backup changed while it was proved");
	}
	if (current.size !== backup.length) return changed(backup.path, "the backup changed while it was proved");
	const found = primaryUnderGate(gates, family);
	if (isRefusal(found)) return found;
	const domain = domainUnderGate(gates, family);
	const slot = domain.slots.get(family.slotKey) ?? allocateSlot(domain, family.slotKey);
	if (isRefusal(slot)) return slot;
	const record = found ?? readDecision(domain, slot);
	if (isRefusal(record)) return record;
	const target = recoveryIncarnation(family, record);
	if (isRefusal(target)) return target;
	const operationId = newId();
	const recovery = {
		operationId,
		backup: { path: backup.path, identity: backup.identity, proof },
		incarnation: target.incarnation ?? newId(),
	};
	const body =
		record.disposition === "active"
			? { ...bodyOf(record), recovery }
			: { ...bodyOf(record), disposition: "recovery-pending" as const, incarnation: recovery.incarnation, recovery };
	const written = writeDecision(domain, slot, record, body, operationId);
	return isRefusal(written) ? written : { kind: "recorded", operationId };
}

/**
 * B's explicit operator recovery, under the held offline migration lock: writes into the primary slot's decision
 * record a recovery record naming `backup` (path, identity, exact proof) and the incarnation it publishes into. The
 * primary must be absent, its slot lease free, and its slot never allocated (or vacant), `active` with its file absent,
 * or already `recovery-pending`; a retired slot or a pending intent refuses `changed`. Changes no file.
 */
export async function recordBackupRecovery(
	migration: OfflineMigration,
	primary: string,
	backup: string,
): Promise<{ readonly kind: "recorded"; readonly operationId: string } | NsRefusal> {
	if (!isLiveMigration(migration))
		throw new JournalNsUsageError("a backup recovery needs the held offline migration lock");
	const family = resolveFamily(primary, "mutate");
	if (isRefusal(family)) return family;
	const backupPath = path.resolve(backup);
	if (backupPath === family.path) throw new JournalNsUsageError("a backup is another file than its primary");
	const pinned = pinFile(backupPath);
	if (isRefusal(pinned)) return pinned;
	try {
		const proof = await proofOf(pinned);
		if (isRefusal(proof))
			return changed(backupPath, `the backup could not be read in full (${describeRefusal(proof)})`);
		const recorded = await withGatesRetrying([family], gates => recordUnderGate(gates, family, pinned, proof));
		if (isRefusal(recorded)) return recorded;
		return recorded.kind === "unknown" ? unknownAsRecovery(recorded, family.path) : recorded;
	} finally {
		fs.closeSync(pinned.fd);
	}
}

/** Under the primary's gate: its slot's recovery record and every candidate, pinned or refused with its error. */
function candidatesUnderGate(
	gates: GateToken,
	family: FamilyRef,
):
	| {
			readonly recovery?: DecisionRecord["recovery"];
			readonly pinned: readonly PinnedFile[];
			readonly refused: readonly NsRefusal[];
	  }
	| NsRefusal {
	const record = primaryUnderGate(gates, family);
	if (isRefusal(record)) return record;
	const { registry } = domainUnderGate(gates, family);
	let names: string[];
	try {
		names = fs.readdirSync(family.dir);
	} catch (error) {
		return ioRefusal(family.dir, error);
	}
	const fold = (name: string) => (registry.namePolicy === "exact" ? name : asciiFold(name));
	const paths = new Set<string>();
	for (const name of names) {
		const entry = classifyNameUnder(name, registry.namePolicy, registry.customJournals);
		if (entry.kind !== "rewrite-backup" || entry.stem === undefined) continue;
		if (fold(entry.stem) === fold(family.stem)) paths.add(path.join(family.dir, name));
	}
	const recovery = record?.recovery;
	if (recovery) paths.add(recovery.backup.path);
	const pinned: PinnedFile[] = [];
	const refused: NsRefusal[] = [];
	for (const file of [...paths].sort()) {
		const pin = pinFile(file);
		if (isRefusal(pin)) refused.push(pin);
		else pinned.push(pin);
	}
	return { recovery, pinned, refused };
}

/**
 * B: under the primary's gate, with the primary absent and its slot lease free, lists every backup candidate of
 * this primary (its rewrite backups and the file a recovery record names) with its identity, exact proof and
 * provenance. "recorded" exactly when the slot's unsettled recovery record names the candidate and its identity and
 * proof still equal the recorded ones; everything else is "unproven". A candidate that cannot be opened, is not a
 * regular file, or cannot be read in full is listed in `refused` as its refusal (at the candidate's path), never
 * left out. Promotes nothing.
 */
export async function admitBackupRecovery(
	primary: string,
): Promise<{ kind: "candidates"; candidates: readonly BackupCandidate[]; refused: readonly NsRefusal[] } | NsRefusal> {
	const family = resolveFamily(primary, "mutate");
	if (isRefusal(family)) return family;
	const listed = await withGatesRetrying([family], gates => candidatesUnderGate(gates, family));
	if (isRefusal(listed)) return listed;
	if ("kind" in listed) return unknownAsRecovery(listed, family.path);
	const candidates: BackupCandidate[] = [];
	const refused = [...listed.refused];
	try {
		for (const pin of listed.pinned) {
			const proof = await proofOf(pin);
			if (isRefusal(proof)) {
				refused.push(proof);
				continue;
			}
			const recovery = listed.recovery;
			const recorded =
				recovery !== undefined &&
				recovery.backup.path === pin.path &&
				sameIdentity(recovery.backup.identity, pin.identity) &&
				sameProof(recovery.backup.proof, proof);
			candidates.push({
				path: pin.path,
				provenance: recorded ? "recorded" : "unproven",
				identity: pin.identity,
				proof,
			});
		}
	} finally {
		for (const pin of listed.pinned) fs.closeSync(pin.fd);
	}
	return { kind: "candidates", candidates, refused };
}
