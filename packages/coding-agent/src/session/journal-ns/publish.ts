/**
 * Publication at an absent name (design N.6, W1.2, S, G, B): the kernel decides absence by a no-replace rename of a
 * sealed private stage (or a link from it); a marker is created exclusively and is visible at once. A journal-family
 * publication allocates its slot if never allocated, checks the alternate live/archive name and the vacant stem,
 * records the create intent with the successor's evidence, publishes, removes any private link and settles the
 * installation. No failure after the kernel publication removes the public name, and nothing copies.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	allocateSlot,
	bodyOf,
	type CreateIntent,
	type DecisionBody,
	type DecisionRecord,
	type Installation,
	type InstallationKind,
	type InstallationSource,
	type IntentPrevious,
	type MoveRecord,
	moveRedirectOf,
	newId,
	readDecision,
	refusedWriteReason,
	writeDecision,
} from "./decision-record";
import {
	type BindingReceipt,
	cancelledBody,
	decisionUnderGate,
	nameState,
	needsRecovery,
	type PinnedCandidate,
	pinCandidate,
	proveCandidate,
	revalidatePinned,
	settledBody,
	settlePinnedCreate,
	stepPendingCreate,
	unknownAsRecovery,
} from "./decision";
import { fsyncDirectory, type GatedDomain, identityOfStat, O_NOFOLLOW, type SlotRecord, sameIdentity } from "./domain";
import { describeRefusal, errorCode, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import {
	domainUnderGate,
	type FamilyRef,
	type GateToken,
	gateCovers,
	localStemRefusal,
	resolveFamily,
	withGatesRetrying,
} from "./gates";
import { headerSessionId } from "./header";
import { journalNsHooks } from "./hooks";
import { checkLocalRootUnit } from "./local-root";
import {
	asciiFold,
	classifyName,
	type EntryKind,
	isProtected,
	LOCAL_ROOT_FOLDER,
	localRootRefusal,
	type NamePolicy,
	NS_DIR,
	readNameRegistry,
	sameName,
	slotKeyFor,
} from "./names";
import { type FileIdentity, journalNsNative } from "./native";
import { type ByteProof, proofOfBytes, sameProof } from "./proof";
import { holdsReservation, type IdReservation } from "./reservation";
import { acquireSlotLease, probeSlotLease } from "./slots";
import { checkSealedStage, type SealedStage, type StageState } from "./stage";
import { fileAdmissionCheck } from "./tree/file-store";
import type { CapabilityState, ProducerCapability } from "./tree/types";
import { bindPublished, sessionBoundElsewhere, type WriterBinding } from "./writer";

/**
 * "recorded" exactly when the primary's slot holds an unsettled backup recovery record that names this candidate and
 * the candidate's identity and exact proof still equal the recorded ones; everything else is "unproven".
 */
export interface BackupCandidate {
	readonly path: string;
	readonly provenance: "recorded" | "unproven";
	readonly identity: FileIdentity;
	readonly proof: ByteProof;
}

export type JournalReason =
	| "create"
	| "copy"
	| "restore"
	| "fork"
	| "unpack"
	| "carry"
	| "replica-join"
	| "backup-recovery";

export type PublishIntent =
	/**
	 * Reason "backup-recovery" (B): `backup` must be a "recorded" candidate of the target. Under the gate the slot's
	 * recovery record must still name it (same identity and proof), the stage's proof must equal the recorded one, and
	 * the copy settles as a new installation of the incarnation the record authorizes, settling the record in the same
	 * update; the backup is kept. Any other reason with `backup` is a usage error.
	 */
	| {
			readonly kind: "journal";
			readonly sessionId: string;
			readonly reservation: IdReservation;
			readonly reason: JournalReason;
			/** L1: the current capability of a managed child, checked in this commit (`not-admitted` otherwise). */
			readonly admission?: ProducerCapability;
			readonly bind?: "owner";
			readonly backup?: BackupCandidate;
	  }
	/**
	 * `source`: the proof of the live version the archive was made from (the decoded content); the stage must be
	 * sealed with `decode: "gzip"` and its decoded proof must equal `source`. Reason "archive": `binding` is the
	 * receipt of the caller's maintenance binding of the live root; under the gates the root's decision still selects
	 * that incarnation and installation at confirmed version `binding.version`, which equals `source`.
	 */
	| {
			readonly kind: "archive";
			readonly sessionId: string;
			readonly reason: "archive" | "strip";
			readonly source: ByteProof;
			readonly binding?: BindingReceipt;
	  }
	/**
	 * A plain cold copy of a live child journal (`source`, the receipt of the caller's maintenance binding of it) into
	 * the artifact directory of the archive copy `destination`. No reservation, admission or writer.
	 */
	| {
			readonly kind: "archive-member";
			readonly sessionId: string;
			readonly source: BindingReceipt;
			readonly destination: PublishReceipt;
	  }
	| { readonly kind: "marker"; readonly bytes: Uint8Array }
	| { readonly kind: "export-member" };

export interface PublishLink {
	readonly sourceSlot: string;
	readonly sourceIncarnation: string;
	readonly sourceInstallation: string;
	readonly destinationPath: string;
	readonly destinationInstallation: string;
}

export interface PublishReceipt {
	readonly __brand: "PublishReceipt";
	readonly path: string;
	readonly identity: FileIdentity;
	readonly proof: ByteProof;
	readonly incarnation?: string;
	readonly installation?: string;
	readonly decisionRevision?: number;
	/** Archive publications: the decoded live version the archive holds. `proof` is always the installed bytes. */
	readonly sourceProof?: ByteProof;
	/** Cold copies: the recorded source binding and archive destination (a root archive is its own destination). */
	readonly link?: PublishLink;
	/** Present when the journal intent asked `bind: "owner"`: bound in the same commit as the publication. */
	readonly writer?: WriterBinding;
}

/** Children walked under a vacant stem before the check gives up and refuses (fail closed, never a long scan). */
const STEM_WALK_LIMIT = 10_000;

/** Rename errors that mean "no no-replace rename here", so a link from the stage is tried. */
const RENAME_UNSUPPORTED: Record<string, true> = { ENOTSUP: true, EOPNOTSUPP: true, ENOSYS: true, EINVAL: true };

/** Link errors that mean "no link from the stage here": with no rename either, publication refuses (no copy). */
const LINK_UNSUPPORTED: Record<string, true> = { ENOTSUP: true, EOPNOTSUPP: true, ENOSYS: true, EPERM: true };

const MARKER_KINDS: Partial<Record<EntryKind, true>> = {
	"lifecycle-mark": true,
	"uncopied-mark": true,
	"derived-mark": true,
};

const SLOT_ENTRY: Record<"journal" | "archive" | "archive-member", EntryKind> = {
	journal: "journal",
	archive: "archive",
	"archive-member": "journal",
};

function changed(file: string, reason: string): NsRefusal {
	return { kind: "changed", path: file, reason };
}

/** The session ID the sealed stage's header line names, read from its pinned descriptor (`headerSessionId`). */
function stageHeaderId(state: StageState, length: number): string | NsRefusal {
	const fd = state.readFd;
	if (fd === undefined) throw new JournalNsUsageError("a sealed stage keeps its pinned descriptor");
	return headerSessionId(fd, length, state.file, "stage");
}

/** The other representation of a journal stem in the same directory: `.jsonl` beside `.jsonl.gz`. */
function alternateOf(target: FamilyRef): string | undefined {
	if (target.entry === "archive") return target.path.slice(0, -".gz".length);
	if (target.entry === "journal") return `${target.path}.gz`;
	return undefined;
}

/** The slot and record of `file`, a name in `domain`'s directory; `undefined` when never allocated. */
function recordOfName(
	domain: GatedDomain,
	file: string,
): { readonly slot: SlotRecord; readonly record: DecisionRecord } | undefined | NsRefusal {
	const key = slotKeyFor(path.basename(file), domain.registry.namePolicy, file);
	if (isRefusal(key)) return key;
	const slot = domain.slots.get(key);
	if (!slot) return undefined;
	const record = readDecision(domain, slot);
	return isRefusal(record) ? record : { slot, record };
}

/**
 * Guard the alternate name as well as the exact one (design: "check both entries under their common gate before
 * publishing either"). A present alternate is allowed only for a deliberate restore beside this session's recorded
 * archive, or for an archive of the very live journal its binding names; an alternate whose record is missing or
 * unreadable blocks both slots.
 */
function checkAlternate(domain: GatedDomain, target: FamilyRef, intent: SlotIntent): NsRefusal | undefined {
	const alternate = alternateOf(target);
	if (!alternate) return undefined;
	const name = nameState(alternate);
	if (isRefusal(name)) return name;
	if (!name.present) return undefined;
	const found = recordOfName(domain, alternate);
	if (isRefusal(found)) return found;
	const record = found?.record;
	const installed = record?.installation;
	const holds = installed !== undefined && name.regular && sameIdentity(installed.identity, name.identity);
	const sameSession = record?.sessionId === intent.sessionId;
	if (intent.kind === "journal" && intent.reason === "restore") {
		if (holds && sameSession && record?.disposition === "read-only" && installed.kind === "archive") return undefined;
	}
	if (intent.kind === "archive" && intent.reason === "archive" && intent.binding && found) {
		const bound = intent.binding.family;
		const sameSlot = sameIdentity(bound.dirIdentity, target.dirIdentity) && bound.slotKey === found.slot.slotKey;
		if (holds && sameSession && sameSlot && record?.disposition === "active") return undefined;
	}
	return { kind: "occupied", path: alternate };
}

/**
 * The vacant-stem check (design: "Do not attach descendants to an unproved root"): before a first publication at a
 * vacant journal stem, the stem's artifact directory may hold no protected descendant, as spelled or ASCII-folded. An
 * unreadable or unbounded listing is inconclusive and refuses. The module's own metadata there is not a descendant.
 * The artifact directory's child named `local` (by the artifact directory's own policy: its registry's, else exact)
 * that is a real directory is the publication's prospective local root (D.2): the walk does not classify inside it
 * and runs {@link checkLocalRootUnit} on it instead.
 */
function checkVacantStem(target: FamilyRef): NsRefusal | undefined {
	const artifact = path.join(target.dir, target.stem);
	const found: string[] = [];
	const pending = [artifact];
	let walked = 0;
	while (pending.length > 0) {
		const dir = pending.pop()!;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			if (dir === artifact && errorCode(error) === "ENOENT") return undefined;
			if (dir === artifact && errorCode(error) === "ENOTDIR") return undefined;
			const why = `the artifact directory of a vacant stem cannot be listed (${describeRefusal(ioRefusal(dir, error))})`;
			return needsRecovery(artifact, why, [dir]);
		}
		let policy: NamePolicy | undefined;
		if (dir === artifact) {
			const registry = readNameRegistry(artifact);
			if (registry !== undefined && "kind" in registry) return registry;
			policy = registry?.namePolicy ?? "exact";
		}
		for (const entry of entries) {
			if (++walked > STEM_WALK_LIMIT) {
				return needsRecovery(artifact, "the artifact directory of a vacant stem is too large to check", [dir]);
			}
			if (entry.name === NS_DIR) continue;
			const child = path.join(dir, entry.name);
			if (policy && entry.isDirectory() && sameName(entry.name, LOCAL_ROOT_FOLDER, policy)) {
				const unit = checkLocalRootUnit(child);
				if (unit) return unit;
				continue;
			}
			if (isProtected(classifyName(entry.name).kind) || isProtected(classifyName(asciiFold(entry.name)).kind)) {
				found.push(child);
			} else if (entry.isDirectory()) pending.push(child);
		}
	}
	if (found.length === 0) return undefined;
	return needsRecovery(artifact, "the artifact directory of a vacant stem holds protected descendants", found.sort());
}

/** Under covering gates: the live binding a cold copy is made from still selects `receipt`'s exact version. */
function checkLiveSource(gates: GateToken, receipt: BindingReceipt, what: string): NsRefusal | undefined {
	if (!gateCovers(gates, receipt.family)) {
		throw new JournalNsUsageError(`the gate token must cover the ${what}'s directory ${receipt.family.dir}`);
	}
	const found = decisionUnderGate(gates, receipt.family);
	if (isRefusal(found)) return found;
	const record = found?.record;
	const current =
		record?.disposition === "active" &&
		record.incarnation === receipt.incarnation &&
		record.installation?.id === receipt.installation &&
		record.version !== undefined &&
		sameProof(record.version, receipt.version);
	if (!current) return changed(receipt.family.path, `source-moved: the ${what}'s binding advanced since its receipt`);
	const name = nameState(receipt.family.path);
	if (isRefusal(name)) return name;
	if (!name.present || !sameIdentity(name.identity, receipt.identity) || name.size !== receipt.version.length) {
		return changed(receipt.family.path, `source-moved: the ${what}'s live file is not its bound version`);
	}
	return undefined;
}

/**
 * Under covering gates: `target` sits in the artifact directory of the archive copy `destination` (by identity), and
 * the destination's name still holds the installation its receipt names.
 */
function checkDestination(gates: GateToken, target: FamilyRef, destination: PublishReceipt): NsRefusal | undefined {
	const destRef = resolveFamily(destination.path, "read");
	if (isRefusal(destRef)) return destRef;
	if (!gateCovers(gates, destRef)) {
		throw new JournalNsUsageError(`the gate token must cover the destination's directory ${destRef.dir}`);
	}
	const artifact = journalNsNative().identity(path.join(destRef.dir, destRef.stem), true);
	if (!artifact || artifact.kind !== "directory" || !sameIdentity(artifact, target.dirIdentity)) {
		return changed(target.dir, "the target directory is not the destination archive's artifact directory");
	}
	const name = nameState(destination.path);
	if (isRefusal(name)) return name;
	const found = decisionUnderGate(gates, destRef);
	if (isRefusal(found)) return found;
	const installed = found?.record.installation;
	const holds =
		name.present &&
		sameIdentity(name.identity, destination.identity) &&
		name.size === destination.proof.length &&
		installed !== undefined &&
		installed.id === destination.installation &&
		sameIdentity(installed.identity, destination.identity);
	return holds ? undefined : changed(destination.path, "the destination archive was replaced since its receipt");
}

type SlotIntent = Extract<PublishIntent, { readonly kind: "journal" | "archive" | "archive-member" }>;

/** What an accepted slot intent installs: its kind, reason, session and cold-copy evidence. */
interface Planned {
	readonly kind: InstallationKind;
	readonly reason: string;
	readonly sessionId: string;
	readonly sourceProof?: ByteProof;
	readonly source?: InstallationSource;
	readonly destination?: { readonly path: string; readonly installation: string };
}

/** The intent's own checks, under the gates and before any write. */
function planIntent(
	gates: GateToken,
	target: FamilyRef,
	state: StageState,
	sealed: SealedStage,
	intent: SlotIntent,
): Planned | NsRefusal {
	switch (intent.kind) {
		case "journal": {
			if (intent.backup && intent.reason !== "backup-recovery") {
				throw new JournalNsUsageError(`a ${intent.reason} publication takes no backup`);
			}
			if (!intent.backup && intent.reason === "backup-recovery") {
				throw new JournalNsUsageError("a backup-recovery publication names its backup");
			}
			if (!holdsReservation(intent.reservation, intent.sessionId)) {
				return changed(target.path, `the reservation for ${intent.sessionId} is not held`);
			}
			const headerId = stageHeaderId(state, sealed.proof.length);
			if (isRefusal(headerId)) return headerId;
			if (headerId !== intent.sessionId) {
				return changed(target.path, `the stage header names session ${headerId}, not ${intent.sessionId}`);
			}
			return { kind: "journal", reason: intent.reason, sessionId: intent.sessionId };
		}
		case "archive": {
			if (!sealed.decodedProof) return changed(target.path, "an archive stage must be sealed with decode gzip");
			if (!sameProof(sealed.decodedProof, intent.source)) {
				return changed(target.path, "the archive's decoded bytes differ from its source");
			}
			const planned = {
				kind: "archive" as const,
				reason: intent.reason,
				sessionId: intent.sessionId,
				sourceProof: intent.source,
			};
			if (intent.reason === "strip") return planned;
			const binding = intent.binding;
			if (!binding) throw new JournalNsUsageError("an archive publication names the binding of its live root");
			if (binding.sessionId !== intent.sessionId) return changed(target.path, "the binding is another session's");
			if (!sameProof(binding.version, intent.source)) {
				return changed(target.path, "source-moved: the binding's version is not the archive's source");
			}
			const refusal = checkLiveSource(gates, binding, "live root");
			if (refusal) return refusal;
			const source = {
				slotKey: binding.family.slotKey,
				incarnation: binding.incarnation,
				installation: binding.installation,
				version: binding.version,
			};
			return { ...planned, source };
		}
		case "archive-member": {
			const { source, destination } = intent;
			if (!destination.installation)
				throw new JournalNsUsageError("an archive member's destination is a slot publication");
			if (source.sessionId !== intent.sessionId)
				return changed(target.path, "the source binding is another session's");
			const live = checkLiveSource(gates, source, "source child");
			if (live) return live;
			const placed = checkDestination(gates, target, destination);
			if (placed) return placed;
			if (!sameProof(sealed.proof, source.version)) {
				return changed(target.path, "the archive member's stage proof differs from its source version");
			}
			return {
				kind: "archive-member",
				reason: "archive",
				sessionId: intent.sessionId,
				sourceProof: source.version,
				source: {
					slotKey: source.family.slotKey,
					incarnation: source.incarnation,
					installation: source.installation,
					version: source.version,
				},
				destination: { path: destination.path, installation: destination.installation },
			};
		}
	}
}

/**
 * The disposition a backup recovery publishes from: its own unsettled record, at an absent primary, on a slot that
 * carries no move redirect (D.8, rechecked under the publication's gate).
 */
function recoveryPrevious(
	target: FamilyRef,
	record: DecisionRecord,
	backup: BackupCandidate,
): IntentPrevious | NsRefusal {
	const recovery = record.recovery;
	const names =
		recovery !== undefined &&
		backup.provenance === "recorded" &&
		recovery.backup.path === backup.path &&
		sameIdentity(recovery.backup.identity, backup.identity) &&
		sameProof(recovery.backup.proof, backup.proof);
	if (!names) return changed(target.path, "no unsettled recovery record of this slot names this backup");
	const redirect = moveRedirectOf(record);
	if (redirect) return changed(target.path, `the slot carries a move redirect: ${redirect}; a backup never takes it`);
	if (record.disposition === "recovery-pending") return "recovery-pending";
	if (record.disposition !== "active")
		return changed(target.path, `a ${record.disposition} slot cannot take a backup recovery`);
	const name = nameState(target.path);
	if (isRefusal(name)) return name;
	return name.present ? { kind: "occupied", path: target.path } : "active";
}

/** Under the gate: the slot's record allows a publication now; returns what a cancelled intent returns to. */
function slotPrevious(
	domain: GatedDomain,
	target: FamilyRef,
	slot: SlotRecord,
	record: DecisionRecord,
	intent: SlotIntent,
): { readonly record: DecisionRecord; readonly previous: IntentPrevious } | NsRefusal {
	const evidence = [target.path];
	let current = record;
	if (current.disposition === "create-pending") {
		const name = nameState(target.path);
		if (isRefusal(name)) return name;
		if (name.present) return { kind: "occupied", path: target.path };
		// The earlier publication did not take effect: cancel it exactly as W1 recovery would, then decide.
		const cancelled = writeDecision(
			domain,
			slot,
			current,
			cancelledBody(current, current.intent!),
			current.intent!.operationId,
		);
		if (isRefusal(cancelled)) return cancelled;
		current = cancelled;
	}
	if (intent.kind === "journal" && intent.reason === "backup-recovery") {
		const previous = recoveryPrevious(target, current, intent.backup!);
		return isRefusal(previous) ? previous : { record: current, previous };
	}
	switch (current.disposition) {
		case "vacant":
		case "retired": {
			// Kernel no-replace still decides; a name already present refuses before any intent is written.
			const name = nameState(target.path);
			if (isRefusal(name)) return name;
			if (name.present) return { kind: "occupied", path: target.path };
			const move = current.move;
			if (move?.role === "destination" && move.phase === "prepared") {
				// A move reserved this slot (design M.2): only that move publishes here.
				return probeSlotLease(domain, slot) === "free"
					? needsRecovery(target.path, "an interrupted move reserved this slot; its recovery settles it", evidence)
					: { kind: "busy", path: target.path };
			}
			return { record: current, previous: current.disposition };
		}
		case "retire-pending":
			return needsRecovery(target.path, "a retirement is pending at this slot", evidence);
		case "recovery-pending":
			return needsRecovery(target.path, "a backup recovery is pending at this slot", evidence);
		default: {
			const name = nameState(target.path);
			if (isRefusal(name)) return name;
			if (name.present) return { kind: "occupied", path: target.path };
			return needsRecovery(target.path, "an installed slot's file is absent without a retirement intent", evidence);
		}
	}
}

/** The backup a recovery copies from must still be the recorded file. */
function checkBackupFile(intent: SlotIntent, record: DecisionRecord, sealed: SealedStage): NsRefusal | undefined {
	if (intent.kind !== "journal" || intent.reason !== "backup-recovery") return undefined;
	const recovery = record.recovery!;
	const name = nameState(recovery.backup.path);
	if (isRefusal(name)) return name;
	if (!name.present || !name.regular || !sameIdentity(name.identity, recovery.backup.identity)) {
		return changed(recovery.backup.path, "the recorded backup changed");
	}
	if (!sameProof(sealed.proof, recovery.backup.proof)) {
		return changed(recovery.backup.path, "the stage is not a copy of the recorded backup");
	}
	return undefined;
}

/**
 * The kernel publication of the stage at `target`: a no-replace rename, else a link from the sealed stage whose
 * private name is then removed under the gate. `EEXIST` is the commit result. No copy: with neither primitive the
 * refusal is `lock-domain-unavailable`.
 */
function kernelPublish(state: StageState, sealed: SealedStage, target: string): NsRefusal | undefined {
	const native = journalNsNative();
	let renameCode: string;
	try {
		native.renameNoReplace(state.file, target);
		return undefined;
	} catch (error) {
		renameCode = errorCode(error) ?? "EIO";
		if (renameCode === "EEXIST") return { kind: "occupied", path: target };
		if (!RENAME_UNSUPPORTED[renameCode]) return ioRefusal(target, error);
	}
	try {
		native.link(state.file, target);
	} catch (error) {
		const linkCode = errorCode(error) ?? "EIO";
		if (linkCode === "EEXIST") return { kind: "occupied", path: target };
		if (!LINK_UNSUPPORTED[linkCode]) return ioRefusal(target, error);
		const reason = `the directory supports neither a no-replace rename (${renameCode}) nor a link from the stage (${linkCode})`;
		return { kind: "lock-domain-unavailable", dir: path.dirname(target), reason };
	}
	const privateLink = native.identity(state.file, false);
	if (privateLink && sameIdentity(privateLink, sealed.identity)) {
		journalNsHooks().stageLinkUnlink?.(state.file);
		fs.unlinkSync(state.file);
	}
	return undefined;
}

/**
 * A publication the kernel refused (`published`) whose create intent `pending` could not be cancelled (`cancelled`).
 * The record is read back ({@link refusedWriteReason}): a cancellation installed before its flush failed is cancelled
 * with its durability not confirmed; one that did not take effect leaves the intent pending; one whose record cannot
 * be read back may leave it pending. Each answer is `needs-recovery` and names every error.
 */
function cancelRefusedPublication(
	domain: GatedDomain,
	slot: SlotRecord,
	pending: DecisionRecord,
	target: string,
	cancelled: NsRefusal,
	published: NsRefusal,
): NsRefusal {
	const refused = `the publication was refused (${describeRefusal(published)})`;
	const why = refusedWriteReason(domain, slot, pending, pending.operationId, cancelled, {
		subject: "the refused publication's intent",
		done: "cancelled",
		step: "cancellation",
		notInstalled: `the refused publication's intent was not cancelled (${describeRefusal(cancelled)}) after ${refused}`,
		after: refused,
	});
	return needsRecovery(target, why, [target]);
}

/**
 * The settle of a publication whose create intent `pending` is recorded and whose name is published: `active` at the
 * next revision, or `needs-recovery` at `target` when the write is refused, with the record read back
 * ({@link refusedWriteReason}).
 */
function settlePublication(
	domain: GatedDomain,
	slot: SlotRecord,
	pending: DecisionRecord,
	body: DecisionBody,
	target: string,
): DecisionRecord | NsRefusal {
	const settled = writeDecision(domain, slot, pending, body, pending.operationId);
	if (!isRefusal(settled)) return settled;
	const why = refusedWriteReason(domain, slot, pending, pending.operationId, settled, {
		subject: "the publication",
		done: "settled",
		step: "settle",
		notInstalled: `the publication is not settled (${describeRefusal(settled)})`,
	});
	return needsRecovery(target, why, [target]);
}

/** After the kernel publication: the name holds the sealed stage's file, as a single-link regular file. */
function verifyPublished(target: string, sealed: SealedStage): boolean {
	const found = journalNsNative().identity(target, false);
	if (!found || found.kind !== "file" || !sameIdentity(found, sealed.identity)) return false;
	const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
	return stat !== undefined && stat.nlink === 1n;
}

function linkOf(installation: Installation, ownPath: string): PublishLink | undefined {
	const source = installation.source;
	if (!source) return undefined;
	return {
		sourceSlot: source.slotKey,
		sourceIncarnation: source.incarnation,
		sourceInstallation: source.installation,
		destinationPath: installation.destination?.path ?? ownPath,
		destinationInstallation: installation.destination?.installation ?? installation.id,
	};
}

function receiptOf(target: FamilyRef, record: DecisionRecord, writer?: WriterBinding): PublishReceipt {
	const installation = record.installation!;
	const link = linkOf(installation, target.path);
	return {
		__brand: "PublishReceipt",
		path: target.path,
		identity: installation.identity,
		proof: installation.proof,
		incarnation: record.incarnation,
		installation: installation.id,
		decisionRevision: record.revision,
		...(installation.sourceProof ? { sourceProof: installation.sourceProof } : {}),
		...(link ? { link } : {}),
		...(writer ? { writer } : {}),
	};
}

function publishSlot(
	gates: GateToken,
	target: FamilyRef,
	sealed: SealedStage | null,
	intent: SlotIntent,
	rebindOperationId?: string,
): PublishReceipt | NsRefusal {
	if (target.entry !== SLOT_ENTRY[intent.kind]) return { kind: "protected", path: target.path, entry: target.entry };
	const state = checkSealedStage(target, sealed);
	if (isRefusal(state)) return state;
	const stage = sealed!;
	const planned = planIntent(gates, target, state, stage, intent);
	if (isRefusal(planned)) return planned;
	// A reservation binds one family (D.4): a session this process binds at another slot refuses before any write.
	if (intent.kind === "journal" && intent.bind === "owner" && sessionBoundElsewhere(intent.sessionId, target)) {
		return { kind: "occupied", path: target.path };
	}
	const admitted = intent.kind === "journal" ? admissionUnderGates(gates, target, intent, rebindOperationId) : {};
	if (isRefusal(admitted)) return admitted;
	const domain = domainUnderGate(gates, target);
	const alternate = checkAlternate(domain, target, intent);
	if (alternate) return alternate;
	let slot = domain.slots.get(target.slotKey);
	if (!slot) {
		if (intent.kind === "journal" && intent.reason === "backup-recovery") {
			return changed(target.path, "no unsettled recovery record of this slot names this backup");
		}
		const allocated = allocateSlot(domain, target.slotKey);
		if (isRefusal(allocated)) return allocated;
		slot = allocated;
	}
	const read = readDecision(domain, slot);
	if (isRefusal(read)) return read;
	const decided = slotPrevious(domain, target, slot, read, intent);
	if (isRefusal(decided)) return decided;
	const backupRefusal = checkBackupFile(intent, decided.record, stage);
	if (backupRefusal) return backupRefusal;
	if (decided.previous === "vacant" || decided.previous === "retired") {
		const stem = checkVacantStem(target);
		if (stem) return stem;
	}
	const lease = intent.kind === "journal" && intent.bind === "owner" ? acquireSlotLease(gates, target) : undefined;
	if (isRefusal(lease)) return lease;
	const fail = (refusal: NsRefusal): NsRefusal => {
		lease?.release();
		return refusal;
	};
	const operationId = newId();
	const installation: Installation = {
		id: newId(),
		kind: planned.kind,
		reason: planned.reason,
		identity: stage.identity,
		proof: stage.proof,
		...(planned.sourceProof ? { sourceProof: planned.sourceProof } : {}),
		...(planned.source ? { source: planned.source } : {}),
		...(planned.destination ? { destination: planned.destination } : {}),
	};
	const createIntent: CreateIntent = {
		operationId,
		sessionId: planned.sessionId,
		incarnation: decided.record.recovery?.incarnation ?? newId(),
		installation,
		stage: { path: state.file, identity: stage.identity },
		previous: decided.previous,
	};
	const pending = writeDecision(
		domain,
		slot,
		decided.record,
		{ ...bodyOf(decided.record), disposition: "create-pending", intent: createIntent, ...admitted },
		operationId,
	);
	if (isRefusal(pending)) return fail(pending);
	journalNsHooks().afterIntent?.(target.path);
	let published: NsRefusal | undefined;
	try {
		published = kernelPublish(state, stage, target.path);
	} catch (error) {
		// The private link could not be removed after the public link: the name stays, the intent stays pending.
		return fail(
			needsRecovery(target.path, `the stage's private link was not removed (${errorCode(error) ?? "error"})`, [
				target.path,
				state.file,
			]),
		);
	}
	if (published) {
		const cancelled = writeDecision(domain, slot, pending, cancelledBody(pending, createIntent), operationId);
		if (!isRefusal(cancelled)) return fail(published);
		return fail(cancelRefusedPublication(domain, slot, pending, target.path, cancelled, published));
	}
	journalNsHooks().afterRename?.(target.path);
	if (!verifyPublished(target.path, stage)) {
		return fail(
			needsRecovery(target.path, "the published name could not be verified; it is kept with its pending intent", [
				target.path,
			]),
		);
	}
	const settled = settlePublication(domain, slot, pending, settledBody(pending, createIntent), target.path);
	if (isRefusal(settled)) return fail(settled);
	if (!lease) return receiptOf(target, settled);
	// The journal is settled: a bind failure keeps the name and reports it, never removes it.
	const writer = bindPublished(gates, target, lease, settled);
	if (isRefusal(writer)) {
		const why = `the journal was published but not bound (${describeRefusal(writer)})`;
		return fail(needsRecovery(target.path, why, [target.path]));
	}
	return receiptOf(target, settled, writer);
}

function publishMarker(gates: GateToken, target: FamilyRef, bytes: Uint8Array): PublishReceipt | NsRefusal {
	if (!MARKER_KINDS[target.entry]) return { kind: "protected", path: target.path, entry: target.entry };
	domainUnderGate(gates, target);
	let fd: number;
	try {
		fd = fs.openSync(
			target.path,
			fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW,
			0o600,
		);
	} catch (error) {
		if (errorCode(error) === "EEXIST") return { kind: "occupied", path: target.path };
		return ioRefusal(target.path, error);
	}
	try {
		let written = 0;
		while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written);
		fs.fsyncSync(fd);
		const identity = identityOfStat(fs.fstatSync(fd, { bigint: true }));
		fsyncDirectory(target.dir);
		return { __brand: "PublishReceipt", path: target.path, identity, proof: proofOfBytes(bytes) };
	} catch (error) {
		// The marker exists: a failed write never removes a public name.
		return needsRecovery(target.path, `the marker was created but not completed (${errorCode(error) ?? "error"})`, [
			target.path,
		]);
	} finally {
		fs.closeSync(fd);
	}
}

function publishExportMember(
	gates: GateToken,
	target: FamilyRef,
	sealed: SealedStage | null,
): PublishReceipt | NsRefusal {
	const domain = domainUnderGate(gates, target);
	if (domain.registry.role !== "export") {
		return { kind: "unsupported", path: target.path, reason: "export members publish only into an export directory" };
	}
	const state = checkSealedStage(target, sealed);
	if (isRefusal(state)) return state;
	const stage = sealed!;
	let published: NsRefusal | undefined;
	try {
		published = kernelPublish(state, stage, target.path);
	} catch (error) {
		return needsRecovery(target.path, `the stage's private link was not removed (${errorCode(error) ?? "error"})`, [
			target.path,
		]);
	}
	if (published) return published;
	if (!verifyPublished(target.path, stage)) {
		return needsRecovery(target.path, "the published name could not be verified; it is kept", [target.path]);
	}
	return { __brand: "PublishReceipt", path: target.path, identity: stage.identity, proof: stage.proof };
}

/**
 * Kernel no-replace publication of a sealed stage (or an exclusive marker) at an absent name, under a token covering
 * `target` (and, for cold copies, the source and destination directories). Occupied is `occupied`; nothing is ever
 * adopted. The stage stays the caller's on refusal. Under the gates, a target at or under a local root on its
 * physical route is `protected` `local-root`, and a local-stem name under a ready ancestor refuses (D.2), so a stale
 * or `"read"` ref refuses too.
 */
export function publishAbsent(
	gates: GateToken,
	target: FamilyRef,
	source: SealedStage | null,
	intent: PublishIntent,
): PublishReceipt | NsRefusal {
	if (!gateCovers(gates, target)) throw new JournalNsUsageError(`the gate token does not cover ${target.path}`);
	const unit = localRootRefusal(target.dir, target.path);
	if (unit) return unit;
	const localStem = localStemRefusal(target.path, target.dir, target.entry, target.stem);
	if (localStem) return localStem;
	switch (intent.kind) {
		case "marker":
			if (source) throw new JournalNsUsageError("a marker publication takes no stage");
			return publishMarker(gates, target, intent.bytes);
		case "export-member":
			return publishExportMember(gates, target, source);
		default:
			return publishSlot(gates, target, source, intent);
	}
}

/** What a move's publication left at its destination (design M.2). */
export interface MovePublication {
	readonly receipt: PublishReceipt;
	readonly record: DecisionRecord;
	/** False when the stage's private link could not be removed: the destination stays a sealed snapshot. */
	readonly singleLink: boolean;
	/** Why the stage's private link could not be removed, when its removal threw. */
	readonly privateLinkKept?: NsRefusal;
}

/**
 * A move's no-replace publication of its sealed stage at its reserved destination (design M.2), under a token covering
 * the destination: the slot must hold this move's `prepared` reservation, be vacant or retired, and the name and its
 * alternate must be absent. The copy settles read-only (a sealed snapshot) and keeps the reservation; only the move's
 * `destination-active` commit makes it writable. A link publication whose private stage name cannot be removed leaves
 * the snapshot multiply linked (`singleLink: false`), never a writable journal. A refused settle write keeps the name
 * with its pending intent, as every publication here does; the move that called it then withdraws that copy when it
 * cancels (move.ts, `withdrawUnsettledCopy`), since the source stays the writable journal.
 */
export function publishMoveStage(
	gates: GateToken,
	target: FamilyRef,
	sealed: SealedStage,
	move: { readonly operationId: string; readonly sessionId: string; readonly capability?: CapabilityState },
): MovePublication | NsRefusal {
	if (!gateCovers(gates, target)) throw new JournalNsUsageError(`the gate token does not cover ${target.path}`);
	// D.2, as publishAbsent: the destination may have become a local root (its owner appeared) since the move staged.
	const unit = localRootRefusal(target.dir, target.path);
	if (unit) return unit;
	const localStem = localStemRefusal(target.path, target.dir, target.entry, target.stem);
	if (localStem) return localStem;
	if (target.entry !== "journal") return { kind: "protected", path: target.path, entry: target.entry };
	const state = checkSealedStage(target, sealed);
	if (isRefusal(state)) return state;
	const headerId = stageHeaderId(state, sealed.proof.length);
	if (isRefusal(headerId)) return headerId;
	if (headerId !== move.sessionId) {
		return changed(target.path, `the stage header names session ${headerId}, not ${move.sessionId}`);
	}
	const domain = domainUnderGate(gates, target);
	const slot = domain.slots.get(target.slotKey);
	if (!slot) return changed(target.path, "the destination slot was never reserved");
	const read = readDecision(domain, slot);
	if (isRefusal(read)) return read;
	const reserved = read.move;
	if (reserved?.operationId !== move.operationId || reserved.role !== "destination" || reserved.phase !== "prepared") {
		return changed(target.path, "the destination slot does not hold this move's reservation");
	}
	if (read.disposition !== "vacant" && read.disposition !== "retired") {
		return changed(target.path, `the destination slot is ${read.disposition}`);
	}
	for (const file of [target.path, `${target.path}.gz`]) {
		const name = nameState(file);
		if (isRefusal(name)) return name;
		if (name.present) return { kind: "occupied", path: file };
	}
	const stem = checkVacantStem(target);
	if (stem) return stem;
	const operationId = newId();
	const installation: Installation = {
		id: newId(),
		kind: "journal",
		reason: "move",
		identity: sealed.identity,
		proof: sealed.proof,
	};
	const createIntent: CreateIntent = {
		operationId,
		sessionId: move.sessionId,
		incarnation: newId(),
		installation,
		stage: { path: state.file, identity: sealed.identity },
		previous: read.disposition,
	};
	const body = {
		...bodyOf(read),
		disposition: "create-pending" as const,
		intent: createIntent,
		...(move.capability ? { capability: move.capability } : {}),
	};
	const pending = writeDecision(domain, slot, read, body, operationId);
	if (isRefusal(pending)) return pending;
	journalNsHooks().afterIntent?.(target.path);
	let singleLink = true;
	let privateLinkKept: NsRefusal | undefined;
	try {
		const published = kernelPublish(state, sealed, target.path);
		if (published) {
			const cancelled = writeDecision(domain, slot, pending, cancelledBody(pending, createIntent), operationId);
			if (!isRefusal(cancelled)) return published;
			return cancelRefusedPublication(domain, slot, pending, target.path, cancelled, published);
		}
	} catch (error) {
		// The public link is made and the stage's private link stays: a sealed snapshot, not a write-ready journal.
		singleLink = false;
		privateLinkKept = ioRefusal(state.file, error);
	}
	journalNsHooks().afterRename?.(target.path);
	const found = journalNsNative().identity(target.path, false);
	if (!found || found.kind !== "file" || !sameIdentity(found, sealed.identity)) {
		return needsRecovery(
			target.path,
			"the published name could not be verified; it is kept with its pending intent",
			[target.path],
		);
	}
	if (singleLink && !verifyPublished(target.path, sealed)) singleLink = false;
	const settled = settlePublication(domain, slot, pending, settledBody(pending, createIntent), target.path);
	if (isRefusal(settled)) return settled;
	return {
		receipt: receiptOf(target, settled),
		record: settled,
		singleLink,
		...(privateLinkKept ? { privateLinkKept } : {}),
	};
}

/**
 * The L1 check of a journal publication (D.6), under the caller's gates and before any allocation: `classifySlotScope`
 * on the physical route, then the capability against every scope record of the re-derived chain. Returns the
 * capability state the slot's decision record keeps, so the writer's next append reads it.
 */
function admissionUnderGates(
	gates: GateToken,
	target: FamilyRef,
	intent: Extract<PublishIntent, { readonly kind: "journal" }>,
	rebindOperationId: string | undefined,
): { readonly capability?: CapabilityState } | NsRefusal {
	const checked = fileAdmissionCheck(gates, target, intent.admission, rebindOperationId);
	if (!isRefusal(checked)) journalNsHooks().treeStep?.("admission-checked", target.path);
	return checked;
}

/**
 * The destination publication inside a move that prepared a rebind (D.6 "A rebinding entry"): the only publication a
 * `rebinding` producer entry admits, the one whose move operation ID it names. Not exported from `index.ts`.
 */
export function publishAbsentForRebind(
	gates: GateToken,
	target: FamilyRef,
	source: SealedStage,
	intent: Extract<PublishIntent, { readonly kind: "journal" }>,
	rebindOperationId: string,
): PublishReceipt | NsRefusal {
	if (!gateCovers(gates, target)) throw new JournalNsUsageError(`the gate token does not cover ${target.path}`);
	return publishSlot(gates, target, source, intent, rebindOperationId);
}

export interface RecoverExpectation {
	readonly kind: "journal" | "archive" | "archive-member";
	readonly sessionId: string;
	readonly installedProof?: ByteProof;
	readonly sourceProof?: ByteProof;
	/**
	 * The incarnation the caller's evidence belongs to. A slot keeps its name through a retirement and a later
	 * publication, and identical bytes prove nothing about which installation they belong to, so evidence of one
	 * incarnation authenticates nothing in a later one: a mismatch is refused by name.
	 */
	readonly incarnation?: string;
	/**
	 * The committed move this receipt belongs to: the operation ID of the move record its decision carries. A move's
	 * replay names it with the incarnation, so a later incarnation, or another move, at the same name with the same
	 * bytes is refused by name instead of answering for the one the caller means. The receipt is the move's
	 * destination, and only a committed move's: a cancelled move's read-only snapshot is refused by name, and a move
	 * whose records decide neither is `needs-recovery`.
	 */
	readonly move?: string;
}

type RecoverStep =
	| { readonly kind: "settle"; readonly pinned: PinnedCandidate }
	| { readonly kind: "verify"; readonly pinned: PinnedCandidate }
	| { readonly kind: "widen"; readonly targets: readonly FamilyRef[] };

/**
 * Whether the move a destination record carries committed, under the gates of both slots. The source record is the
 * move's commit point (design M.3): `destination-active` on either record is committed (the destination is marked so
 * only after the source), `source-active` on either is cancelled with the source left the writable journal, and a
 * source still `prepared`, or no longer carrying this move, decides nothing. A source that cannot be resolved or read
 * is `needs-recovery` naming its error: its record was never read, so it decides nothing either.
 */
function moveOutcomeUnderGate(
	gates: GateToken,
	target: FamilyRef,
	move: MoveRecord,
): "committed" | "cancelled" | "undecided" | Extract<RecoverStep, { readonly kind: "widen" }> | NsRefusal {
	if (move.phase === "destination-active") return "committed";
	if (move.phase === "source-active") return "cancelled";
	const unread = (refusal: NsRefusal): NsRefusal =>
		needsRecovery(
			target.path,
			`the move's outcome cannot be read: its source record could not be read (${describeRefusal(refusal)})`,
			[target.path, move.source.path],
		);
	const source = resolveFamily(move.source.path, "mutate");
	if (isRefusal(source)) return unread(source);
	if (!gateCovers(gates, source)) return { kind: "widen", targets: [source] };
	const found = decisionUnderGate(gates, source);
	if (isRefusal(found)) return unread(found);
	const atSource = found?.record.move;
	if (atSource?.operationId !== move.operationId || atSource.role !== "source") return "undecided";
	if (atSource.phase === "destination-active") return "committed";
	if (atSource.phase === "source-active") return "cancelled";
	return "undecided";
}

/** Under the gate: settle a pending create first, else check the installation record and pin the installed file. */
function recoverUnderGate(gates: GateToken, target: FamilyRef, expect: RecoverExpectation): RecoverStep | NsRefusal {
	const found = decisionUnderGate(gates, target);
	if (isRefusal(found)) return found;
	const name = nameState(target.path);
	if (isRefusal(name)) return name;
	if (found === undefined) {
		if (!name.present) return changed(target.path, "no publication was settled at this name");
		return needsRecovery(target.path, "a file the module never published has no installation record", [target.path]);
	}
	const { slot, record } = found;
	if (record.disposition === "create-pending") {
		const step = stepPendingCreate(gates, target, slot, record);
		if (isRefusal(step)) return step;
		if (step.kind === "cancelled") return changed(target.path, "the interrupted publication did not take effect");
		return { kind: "settle", pinned: step };
	}
	const installed = record.installation;
	if (!installed || (record.disposition !== "active" && record.disposition !== "read-only")) {
		if (name.present)
			return needsRecovery(target.path, "the file at the name has no installation record", [target.path]);
		return changed(target.path, "no publication is installed at this name");
	}
	if (installed.kind !== expect.kind || record.sessionId !== expect.sessionId) {
		return changed(target.path, "another publication is installed at this name");
	}
	if (!name.present || !sameIdentity(name.identity, installed.identity)) {
		return changed(target.path, "a different file is at the name");
	}
	if (expect.installedProof && !sameProof(expect.installedProof, installed.proof)) {
		return changed(target.path, "the installed proof is not the expected one");
	}
	if (expect.sourceProof && (!installed.sourceProof || !sameProof(expect.sourceProof, installed.sourceProof))) {
		return changed(target.path, "the recorded source proof is not the expected one");
	}
	if (expect.incarnation !== undefined && record.incarnation !== expect.incarnation) {
		return changed(target.path, "a later incarnation owns this slot");
	}
	if (expect.move !== undefined) {
		const move = record.move;
		// A later move from this slot replaces its single move record, and a cancelled one removes it.
		if (move === undefined) return changed(target.path, "the slot holds no move record");
		if (move.operationId !== expect.move) {
			return changed(target.path, "another operation's move record owns this slot");
		}
		if (move.role !== "destination")
			return changed(target.path, "this slot is the move's source, not its destination");
		const outcome = moveOutcomeUnderGate(gates, target, move);
		if (isRefusal(outcome)) return outcome;
		if (typeof outcome === "object") return outcome;
		if (outcome === "cancelled") {
			return changed(target.path, "the move was cancelled: the source stayed the writable journal");
		}
		if (outcome === "undecided") {
			return needsRecovery(target.path, "the move's records show it neither committed nor cancelled", [
				target.path,
				move.source.path,
			]);
		}
	}
	// The receipt is of the installed bytes: a journal written since then (its confirmed version is no longer the
	// installation's proof) refuses by that reason, before its file is pinned at the installation's length.
	const version = record.version;
	if (version !== undefined && !sameProof(version, installed.proof)) {
		return changed(
			target.path,
			version.length > installed.proof.length
				? `the journal grew after its installation (from ${installed.proof.length} to ${version.length} bytes)`
				: "the journal was rewritten after its installation",
		);
	}
	const pinned = pinCandidate(target.path, installed.identity, installed.proof.length, record);
	return isRefusal(pinned) ? pinned : { kind: "verify", pinned };
}

/**
 * G "identical retry" after a stop: the receipt of a publication the module already made at `target`, without
 * republishing. A pending create is first completed as W1 recovery completes it. The installed bytes are streamed
 * from a pinned descriptor outside the gate and must equal the recorded proof; the record and name are revalidated
 * under the gate. A name with no installation record is `needs-recovery` (never adopted); a different identity or
 * proof is `changed`, and so is evidence of an incarnation, or of a move, that no longer owns the slot. Evidence of a
 * move answers only for its committed destination: the source record, its commit point, is read under its own gate too.
 */
export async function recoverPublishReceipt(
	target: FamilyRef,
	expect: RecoverExpectation,
): Promise<PublishReceipt | NsRefusal> {
	for (let round = 0; round < 2; round++) {
		let gated = await withGatesRetrying([target], gates => recoverUnderGate(gates, target, expect));
		if (!isRefusal(gated) && gated.kind === "widen") {
			const targets = [target, ...gated.targets];
			gated = await withGatesRetrying(targets, gates => recoverUnderGate(gates, target, expect));
		}
		if (isRefusal(gated)) return gated;
		if (gated.kind === "unknown") return unknownAsRecovery(gated, target.path);
		if (gated.kind === "widen") {
			return needsRecovery(target.path, "the move's source moved while its record was read", [target.path]);
		}
		const step = gated;
		const { pinned } = step;
		try {
			const proof = await proveCandidate(pinned, target.path);
			const outcome = await withGatesRetrying([target], (gates): PublishReceipt | NsRefusal | "settled" => {
				if (step.kind === "settle") {
					const settled = settlePinnedCreate(gates, target, pinned, proof);
					return isRefusal(settled) ? settled : "settled";
				}
				const found = revalidatePinned(gates, target, pinned);
				if (isRefusal(found)) return found;
				const installed = found.record.installation!;
				if (isRefusal(proof)) {
					return changed(
						target.path,
						`the installed bytes could not be read as the recorded proof (${describeRefusal(proof)})`,
					);
				}
				if (!sameProof(proof, installed.proof)) {
					return changed(target.path, "the installed bytes differ from the recorded proof");
				}
				return receiptOf(target, found.record);
			});
			if (outcome === "settled") continue;
			if ("__brand" in outcome || isRefusal(outcome)) return outcome;
			return unknownAsRecovery(outcome, target.path);
		} finally {
			fs.closeSync(pinned.fd);
		}
	}
	return changed(target.path, "the publication settled but its receipt could not be read");
}
