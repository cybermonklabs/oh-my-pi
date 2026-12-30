/**
 * Writer bindings (design W, W1). A binding holds the slot's long lease, a read-write descriptor pinned to the
 * installed file, and the receipt of the version it confirmed; this process hands out one generation per acquisition.
 *
 * Every write commits under the gates of the binding's route (both directories of a leaf alias): it revalidates the
 * route, the name's file and the decision record's installation and confirmed version first, records the intended
 * extent and its digest, writes through the pinned descriptor, verifies the new span and settles the new version. A
 * failed revalidation writes nothing, also under a caller's covering gate token: the version check decides, not the
 * lock. Binding streams the pinned file's proof outside every gate and requires the record's confirmed version.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseTitleSlotLine } from "../session-title-slot";
import {
	type BindingReceipt,
	bindingReceiptOf,
	clearedWriteBody,
	decisionUnderGate,
	nameState,
	needsRecovery,
	resolveBinding,
	settledWriteBody,
	unknownAsRecovery,
} from "./decision";
import {
	bodyOf,
	type DecisionRecord,
	decisionPath,
	type Installation,
	isCommittedMoveSource,
	newId,
	refusedWriteReason,
	type WriteExtent,
	type WriteIntent,
	writeDecision,
} from "./decision-record";
import {
	type GatedDomain,
	identityKey,
	identityOfStat,
	O_NOFOLLOW,
	renameNeedsClosedTarget,
	renameOverSealed,
	sameIdentity,
	type SlotRecord,
} from "./domain";
import { describeRefusal, errorCode, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import {
	ambientGateToken,
	domainUnderGate,
	type FamilyRef,
	type GateTarget,
	type GateToken,
	gateCovers,
	resolveFamily,
	tryWithGatesSync,
	withGatesRetrying,
} from "./gates";
import { headerSessionId } from "./header";
import { journalNsHooks } from "./hooks";
import { type FileIdentity, journalNsNative } from "./native";
import {
	type ByteProof,
	extendProof,
	PROOF_BLOCK_BYTES,
	ProofBuilder,
	proofOrRefusal,
	readAt,
	sameProof,
} from "./proof";
import { holdsReservation, type IdReservation } from "./reservation";
import { acquireSlotLease, type SlotLease } from "./slots";
import { checkSealedStage, type SealedStage } from "./stage";
import { admissionTargets, coveredAdmissionCheck, resolvePendingIntent } from "./tree/file-store";
import { captureRefusal } from "./tree/ops";
import { capabilityStateRefusal, isUnknown } from "./tree/store";
import type { MutationReceipt, ProducerCapability } from "./tree/types";

export interface WriterBinding {
	/**
	 * `receipt` reads the binding's current confirmed version: after a settled `appendOwned`, `updateTitleOwned` or
	 * `replaceOwned` it is the committed one. Read it after the write that it must cover.
	 */
	readonly __brand: "WriterBinding";
	readonly receipt: BindingReceipt;
	readonly mode: "owner" | "maintenance";
	/** Process-local; a reacquired binding starts at a new generation. */
	readonly generation: number;
	readonly state: "writable" | "revoked";
}

/** The physical route of a binding: the slot it writes, and the leaf alias it was bound through, if any. */
export interface WriterRoute {
	/** The family whose slot the binding writes (a leaf alias's referent). */
	readonly family: FamilyRef;
	/** A leaf alias (design N.5): the link's family and the target text it held at binding. */
	readonly alias?: { readonly link: FamilyRef; readonly target: string };
}

type Revocation = "released" | "handed-over" | "moved";

/** What this module knows of a binding it issued (retirement and move read it; callers never see it). */
export interface WriterState {
	readonly route: WriterRoute;
	readonly sessionId: string;
	readonly mode: "owner" | "maintenance";
	readonly lease: SlotLease;
	receipt: BindingReceipt;
	/** The read-write descriptor pinned to the installed file. */
	fd: number | undefined;
	identity: FileIdentity;
	revoked: Revocation | undefined;
	/** Open snapshots: each fences title edits, replacement, retirement and move on this binding. */
	snapshots: number;
}

const writers = new WeakMap<WriterBinding, WriterState>();
let generations = 0;

/** The live bindings of this process per session ID: a reservation binds one family (D.4). */
const boundSessions = new Map<string, { readonly slot: string; count: number }>();

function changed(file: string, reason: string): NsRefusal {
	return { kind: "changed", path: file, reason };
}

function usage(message: string): JournalNsUsageError {
	return new JournalNsUsageError(message);
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Count one more binding of `sessionId` to `family`; another family already bound is `occupied`. */
function claimSession(sessionId: string, family: FamilyRef): NsRefusal | undefined {
	const key = `${identityKey(family.dirIdentity)}/${family.slotKey}`;
	const bound = boundSessions.get(sessionId);
	if (bound && bound.slot !== key) return { kind: "occupied", path: family.path };
	if (bound) bound.count++;
	else boundSessions.set(sessionId, { slot: key, count: 1 });
	return undefined;
}

function dropSession(sessionId: string): void {
	const bound = boundSessions.get(sessionId);
	if (!bound) return;
	bound.count--;
	if (bound.count <= 0) boundSessions.delete(sessionId);
}

/** Whether this process binds `sessionId` at another slot than `family`'s (D.4: a reservation binds one family). */
export function sessionBoundElsewhere(sessionId: string, family: FamilyRef): boolean {
	const bound = boundSessions.get(sessionId);
	return bound !== undefined && bound.slot !== `${identityKey(family.dirIdentity)}/${family.slotKey}`;
}

/** The gate targets of a route: the link's directory and the referent's, one deduplicated set. */
export function routeTargets(route: WriterRoute): GateTarget[] {
	return route.alias ? [route.alias.link, route.family] : [route.family];
}

/**
 * `file` resolved for mutation. A leaf link resolves to its referent's family and records itself as the alias route;
 * a link to a link cannot be proved and is `unsupported`.
 */
export function resolveRoute(file: string): WriterRoute | NsRefusal {
	const named = resolveFamily(file, "mutate");
	if (isRefusal(named)) return named;
	let leaf: fs.Stats | undefined;
	try {
		leaf = fs.lstatSync(named.path, { throwIfNoEntry: false });
	} catch (error) {
		return ioRefusal(named.path, error);
	}
	if (!leaf?.isSymbolicLink()) return { family: named };
	let target: string;
	try {
		target = fs.readlinkSync(named.path);
	} catch (error) {
		return ioRefusal(named.path, error);
	}
	const referent = resolveFamily(path.resolve(named.dir, target), "mutate");
	if (isRefusal(referent)) return referent;
	let referentLeaf: fs.Stats | undefined;
	try {
		referentLeaf = fs.lstatSync(referent.path, { throwIfNoEntry: false });
	} catch (error) {
		return ioRefusal(referent.path, error);
	}
	if (referentLeaf?.isSymbolicLink()) {
		return { kind: "unsupported", path: named.path, reason: "a link to a link cannot be proved" };
	}
	return { family: referent, alias: { link: named, target } };
}

/**
 * Under the route's gates: a leaf alias still `lstat`s as the same link, with the same target text, reaching the
 * bound referent (design N.5: "Revalidate the alias before every commit").
 */
function checkAlias(route: WriterRoute): NsRefusal | undefined {
	const alias = route.alias;
	if (!alias) return undefined;
	const link = alias.link.path;
	let leaf: fs.Stats | undefined;
	let target: string;
	try {
		leaf = fs.lstatSync(link, { throwIfNoEntry: false });
		if (!leaf?.isSymbolicLink()) return changed(link, "the leaf link was replaced");
		target = fs.readlinkSync(link);
	} catch (error) {
		return ioRefusal(link, error);
	}
	if (target !== alias.target) return changed(link, "the leaf link names another target");
	const native = journalNsNative();
	const reached = native.identity(link, true);
	const referent = native.identity(route.family.path, false);
	if (!reached || !referent || !sameIdentity(reached, referent)) {
		return changed(link, "the leaf link no longer reaches the bound journal");
	}
	return undefined;
}

/**
 * Open the installed file `file` read-write without following a final link, making it owner-writable through a
 * descriptor first (a publication leaves it 0o400). It must be `identity` (checked on both descriptors).
 */
function pinWritable(file: string, identity: FileIdentity): number | NsRefusal {
	let readFd: number;
	try {
		readFd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return ioRefusal(file, error);
	}
	try {
		const stat = fs.fstatSync(readFd, { bigint: true });
		if (!stat.isFile() || !sameIdentity(identityOfStat(stat), identity)) {
			return changed(file, "the name holds another file than the one bound");
		}
		const mode = Number(stat.mode & 0o777n);
		if ((mode & 0o600) !== 0o600) fs.fchmodSync(readFd, mode | 0o600);
		const fd = fs.openSync(file, fs.constants.O_RDWR | O_NOFOLLOW);
		if (!sameIdentity(identityOfStat(fs.fstatSync(fd, { bigint: true })), identity)) {
			fs.closeSync(fd);
			return changed(file, "the name holds another file than the one bound");
		}
		return fd;
	} catch (error) {
		return ioRefusal(file, error);
	} finally {
		fs.closeSync(readFd);
	}
}

function issue(state: WriterState): WriterBinding {
	const generation = ++generations;
	const writer: WriterBinding = {
		__brand: "WriterBinding",
		mode: state.mode,
		generation,
		get receipt() {
			return state.receipt;
		},
		get state() {
			return state.revoked || !state.lease.held ? "revoked" : "writable";
		},
	};
	writers.set(writer, state);
	return writer;
}

/**
 * The owner binding a publication with `bind: "owner"` issues inside its own commit, after settlement: the new
 * journal is made writable through its descriptor and pinned, so the returned writer appends at once.
 */
export function bindPublished(
	gates: GateToken,
	family: FamilyRef,
	lease: SlotLease,
	record: DecisionRecord,
): WriterBinding | NsRefusal {
	if (!gateCovers(gates, family)) throw usage(`the gate token does not cover ${family.path}`);
	const receipt = bindingReceiptOf(family, record);
	const fd = pinWritable(family.path, receipt.identity);
	if (isRefusal(fd)) return fd;
	const claimed = claimSession(receipt.sessionId, family);
	if (claimed) {
		fs.closeSync(fd);
		return claimed;
	}
	return issue({
		route: { family },
		sessionId: receipt.sessionId,
		mode: "owner",
		lease,
		receipt,
		fd,
		identity: receipt.identity,
		revoked: undefined,
		snapshots: 0,
	});
}

/** An intent that must be resolved before anything binds or writes at the slot (W1.5, W2, B, E). */
function unresolvedIntent(family: FamilyRef, record: DecisionRecord): NsRefusal | undefined {
	const pending =
		record.intent?.operationId ??
		record.write?.operationId ??
		record.recovery?.operationId ??
		record.pendingTreeIntent?.operationId;
	const unsettled =
		record.disposition === "create-pending" ||
		record.disposition === "retire-pending" ||
		record.disposition === "recovery-pending";
	if (pending === undefined && !unsettled) return undefined;
	const what =
		record.write?.kind ?? (record.pendingTreeIntent ? "tree" : record.recovery ? "recovery" : record.disposition);
	return changed(family.path, `pending-intent: the record holds an unresolved ${what} intent`);
}

/** A pinned read-only descriptor of the active installation, taken under the gate for a binding. */
interface BindPin {
	readonly fd: number;
	readonly identity: FileIdentity;
	readonly decisionId: string;
	readonly revision: number;
	readonly incarnation: string;
	readonly installation: string;
	readonly version: ByteProof;
	readonly sessionId: string | undefined;
}

/**
 * Under the route's gates: the slot holds an active installation with no unresolved intent, and the name's file is
 * that installation at its confirmed length; it is pinned for the proof. Another file or another length is a write
 * outside the protocol: `needs-recovery`, nothing adopted.
 */
function pinForBind(gates: GateToken, route: WriterRoute): BindPin | NsRefusal {
	const alias = checkAlias(route);
	if (alias) return alias;
	const { family } = route;
	const found = decisionUnderGate(gates, family);
	if (found === undefined) return changed(family.path, "no journal was ever bound at this name");
	if (isRefusal(found)) return found;
	const { slot, record } = found;
	const pending = unresolvedIntent(family, record);
	if (pending) return pending;
	if (record.disposition !== "active") return changed(family.path, `the slot is ${record.disposition}`);
	const installed = record.installation!;
	const version = record.version!;
	const evidence = [family.path, decisionPath(domainUnderGate(gates, family).dir, slot)];
	let fd: number;
	try {
		fd = fs.openSync(family.path, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return needsRecovery(family.path, "an installed slot's file is absent without a retirement intent", evidence);
		}
		return ioRefusal(family.path, error);
	}
	const stat = fs.fstatSync(fd, { bigint: true });
	if (!stat.isFile() || !sameIdentity(identityOfStat(stat), installed.identity)) {
		fs.closeSync(fd);
		return needsRecovery(family.path, "another file holds the bound journal's name", evidence);
	}
	if (Number(stat.size) !== version.length) {
		fs.closeSync(fd);
		return needsRecovery(
			family.path,
			"the journal's length is not its confirmed version: a write outside the protocol",
			evidence,
		);
	}
	return {
		fd,
		identity: installed.identity,
		decisionId: record.decisionId,
		revision: record.revision,
		incarnation: record.incarnation!,
		installation: installed.id,
		version,
		sessionId: record.sessionId,
	};
}

/**
 * `bindWriter`'s first half: resolved, header checked, descriptor pinned and the installed proof streamed outside
 * every gate. It holds no lease and no reservation and confers no write authority.
 */
export interface PreparedBinding {
	readonly __brand: "PreparedBinding";
	readonly family: FamilyRef;
	readonly sessionId: string;
	readonly version: ByteProof;
	readonly decisionRevision: number;
	release(): void;
}

interface PreparedState {
	readonly route: WriterRoute;
	readonly mode: "owner" | "maintenance";
	readonly sessionId: string;
	readonly pin: BindPin;
	/** The L1 admission receipt a managed child's binding presents (`acquirePreparedBinding`). */
	admission?: ProducerCapability;
	used: boolean;
	released: boolean;
}

const preparations = new WeakMap<PreparedBinding, PreparedState>();

function closePrepared(state: PreparedState): void {
	if (state.released) return;
	state.released = true;
	fs.closeSync(state.pin.fd);
}

/**
 * Prepare a binding of the active journal at `input.path` (a leaf link binds its referent and records the alias):
 * pending intents are resolved first (`resolveBinding`), the file is pinned under the gate, its proof is streamed
 * outside the gate and must equal the record's confirmed version (else `needs-recovery`, nothing adopted), and its
 * header must name `input.sessionId` (else `changed`).
 */
export async function prepareWriterBinding(input: {
	readonly path: string;
	readonly sessionId: string;
	readonly mode: "owner" | "maintenance";
}): Promise<PreparedBinding | NsRefusal> {
	const route = resolveRoute(input.path);
	if (isRefusal(route)) return route;
	const { family } = route;
	const resolution = await resolveBinding(family);
	if (isRefusal(resolution)) return resolution;
	if (resolution.kind !== "active") {
		const what = resolution.kind === "vacant" ? "no live journal is bound" : "a read-only publication is";
		return changed(family.path, `${what} at this name`);
	}
	const pinned = await withGatesRetrying(routeTargets(route), gates => pinForBind(gates, route));
	if (isRefusal(pinned)) return pinned;
	if ("kind" in pinned) return unknownAsRecovery(pinned, family.path);
	let keep = false;
	try {
		const proof = await proofOrRefusal(pinned.fd, pinned.version.length, family.path);
		if (isRefusal(proof) || !sameProof(proof, pinned.version)) {
			// A record that moved during the stream is a protocol write (an edit by the lease holder), not one
			// outside the protocol: the preparation is stale, never needs-recovery.
			const still = await withGatesRetrying(routeTargets(route), gates => {
				const found = decisionUnderGate(gates, family);
				if (isRefusal(found)) return found;
				return found?.record.decisionId === pinned.decisionId && found.record.revision === pinned.revision;
			});
			if (isRefusal(still)) return still;
			if (!still) return changed(family.path, "decision-moved: the record moved while the binding was proved");
			const why = isRefusal(proof)
				? `the journal's bytes could not be read as its confirmed version (${describeRefusal(proof)})`
				: "the journal's bytes are not its confirmed version";
			return needsRecovery(family.path, why, [family.path]);
		}
		const header = headerSessionId(pinned.fd, pinned.version.length, family.path, "journal");
		if (isRefusal(header)) return header;
		if (header !== input.sessionId || pinned.sessionId !== input.sessionId) {
			return changed(family.path, `the journal is session ${header}, not ${input.sessionId}`);
		}
		const state: PreparedState = {
			route,
			mode: input.mode,
			sessionId: input.sessionId,
			pin: pinned,
			used: false,
			released: false,
		};
		const prepared: PreparedBinding = {
			__brand: "PreparedBinding",
			family,
			sessionId: input.sessionId,
			version: pinned.version,
			decisionRevision: pinned.revision,
			release: () => closePrepared(state),
		};
		preparations.set(prepared, state);
		keep = true;
		return prepared;
	} finally {
		if (!keep) fs.closeSync(pinned.fd);
	}
}

/**
 * Under the gate at acquisition: the record is still the prepared revision with the prepared installation and
 * confirmed version, and the name and the pinned file are still the prepared file at that length.
 */
function preparedMoved(state: PreparedState, record: DecisionRecord): NsRefusal | undefined {
	const { family } = state.route;
	const { pin } = state;
	if (record.decisionId !== pin.decisionId || record.revision !== pin.revision) {
		return changed(
			family.path,
			`decision-moved: the record is at revision ${record.revision}, prepared at ${pin.revision}`,
		);
	}
	const sameVersion =
		record.disposition === "active" &&
		record.incarnation === pin.incarnation &&
		record.installation?.id === pin.installation &&
		record.version !== undefined &&
		sameProof(record.version, pin.version);
	if (!sameVersion) return changed(family.path, "decision-moved: the confirmed version moved");
	const name = nameState(family.path);
	if (isRefusal(name)) return name;
	if (!name.present || !sameIdentity(name.identity, pin.identity)) {
		return changed(family.path, "decision-moved: the name holds another file");
	}
	if (Number(fs.fstatSync(pin.fd, { bigint: true }).size) !== pin.version.length) {
		return changed(family.path, "decision-moved: the pinned file's length moved");
	}
	return undefined;
}

function acquireUnderGate(gates: GateToken, state: PreparedState): WriterBinding | NsRefusal {
	const { route, pin } = state;
	const { family } = route;
	const lease = acquireSlotLease(gates, family);
	if (isRefusal(lease)) return lease;
	const refuse = (refusal: NsRefusal): NsRefusal => {
		lease.release();
		return refusal;
	};
	const alias = checkAlias(route);
	if (alias) return refuse(alias);
	const found = decisionUnderGate(gates, family);
	if (found === undefined) return refuse(changed(family.path, "the slot's allocation disappeared"));
	if (isRefusal(found)) return refuse(found);
	const pending = unresolvedIntent(family, found.record);
	if (pending) return refuse(pending);
	const moved = preparedMoved(state, found.record);
	if (moved) return refuse(moved);
	// L1 at bind (D.6): a managed child's capability against every scope record of the re-derived chain, and the
	// capability state the slot's record keeps, inside this commit.
	const admitted = bindAdmission(gates, family, state.admission, found.record);
	if (admitted) return refuse(admitted);
	const fd = pinWritable(family.path, pin.identity);
	if (isRefusal(fd)) return refuse(fd);
	const claimed = claimSession(state.sessionId, family);
	if (claimed) {
		fs.closeSync(fd);
		return refuse(claimed);
	}
	return issue({
		route,
		sessionId: state.sessionId,
		mode: state.mode,
		lease,
		receipt: bindingReceiptOf(family, found.record),
		fd,
		identity: pin.identity,
		revoked: undefined,
		snapshots: 0,
	});
}

/**
 * The L1 check of a binding under `gates` (D.6): `fileAdmissionCheck` on the physical route (a standalone slot needs
 * nothing; a managed child needs `admission`, current in every scope record, which the gates must cover), then the
 * capability state the slot's decision record keeps for that capability (revoked, settled or prepared refuses).
 */
function bindAdmission(
	gates: GateToken,
	family: FamilyRef,
	admission: ProducerCapability | undefined,
	record: DecisionRecord,
): NsRefusal | undefined {
	const checked = coveredAdmissionCheck(gates, family, admission);
	if (isRefusal(checked)) return checked;
	const held = record.capability;
	if (checked.capability && held && held.capabilityId === admission?.capabilityId) {
		return capabilityStateRefusal(family.path, held);
	}
	return undefined;
}

/** The gates a binding of `route` takes: its route, and every enclosing scope directory of a managed child. */
function bindTargets(route: WriterRoute): GateTarget[] | NsRefusal {
	const scopes = admissionTargets(route.family);
	if (isUnknown(scopes)) return unknownAsRecovery(scopes, route.family.path);
	if (isRefusal(scopes)) return scopes;
	return [...routeTargets(route), ...scopes];
}

/**
 * Synchronous second half: requires `reservation` held for the prepared session ID, takes the slot's long lease
 * without waiting (`busy` otherwise) and, under the gate, revalidates the prepared record, installation, version,
 * name and pinned file; a change is `changed` (`decision-moved` or `pending-intent`) and the lease is released. A
 * managed child needs `admission`, checked in the same commit (L1). A preparation is single use.
 */
export function acquirePreparedBinding(
	prepared: PreparedBinding,
	input: { readonly reservation: IdReservation; readonly admission?: ProducerCapability },
): WriterBinding | NsRefusal {
	const state = preparations.get(prepared);
	if (!state) throw usage("acquirePreparedBinding takes a preparation this module issued");
	if (state.used || state.released) throw usage("a preparation is single use");
	state.used = true;
	try {
		if (!holdsReservation(input.reservation, state.sessionId)) {
			return changed(state.route.family.path, `the reservation for ${state.sessionId} is not held`);
		}
		const targets = bindTargets(state.route);
		if (isRefusal(targets)) return targets;
		if (input.admission) state.admission = input.admission;
		return tryWithGatesSync(targets, gates => acquireUnderGate(gates, state));
	} finally {
		closePrepared(state);
	}
}

/**
 * Bind a writer to the active journal at `input.path`: `prepareWriterBinding` then `acquirePreparedBinding`.
 * "maintenance" is exclusive even in one process (the slot lease is).
 */
export async function bindWriter(input: {
	readonly path: string;
	readonly sessionId: string;
	readonly reservation: IdReservation;
	readonly mode: "owner" | "maintenance";
	readonly admission?: ProducerCapability;
}): Promise<WriterBinding | NsRefusal> {
	const prepared = await prepareWriterBinding(input);
	if (isRefusal(prepared)) return prepared;
	return acquirePreparedBinding(prepared, input);
}

/** The state of a live binding. A released binding used is a usage error; a superseded one is `changed`. */
export function liveWriterState(writer: WriterBinding): WriterState | NsRefusal {
	const state = writers.get(writer);
	if (!state) throw usage("a write takes a WriterBinding this module issued");
	if (state.revoked === "released") throw usage("a released writer binding was used");
	const file = state.route.family.path;
	if (state.revoked === "handed-over")
		return changed(file, "the binding was handed over; an old binding gains no authority");
	if (state.revoked === "moved")
		return changed(file, "the binding moved to its destination; an old binding gains no authority");
	if (!state.lease.held || state.fd === undefined) return changed(file, "the binding no longer holds its slot lease");
	return state;
}

/**
 * Run `body` under the gates of the binding's route: the running commit's ambient token when it covers the route (no
 * second gate), a usage error when it does not, else the route's own gates.
 */
function underRouteGates<T>(
	state: WriterState,
	body: (gates: GateToken, ambient: boolean) => T | NsRefusal,
): T | NsRefusal {
	const targets = routeTargets(state.route);
	const ambient = ambientGateToken();
	if (ambient) {
		if (!targets.every(target => gateCovers(ambient, target))) {
			throw usage(`the running commit's gate token does not cover the route of ${state.route.family.path}`);
		}
		return body(ambient, true);
	}
	return tryWithGatesSync(targets, gates => body(gates, false));
}

/** What a write commit revalidated: the slot, its record and the domain it is in. */
export interface CheckedWrite {
	readonly slot: SlotRecord;
	readonly record: DecisionRecord;
	readonly domain: GatedDomain;
	readonly evidence: readonly string[];
}

/**
 * Under the route's gates, before any write: the alias route, the decision record (no mark, no pending write, the
 * binding's incarnation, installation and confirmed version) and the name's file (the pinned one); then the pinned
 * file's length must be the confirmed length, else a write outside the protocol is `needs-recovery`. A write (not a
 * retirement) also reads the capability state the record keeps (L1.4): a revoked, settled, prepared or sealed-out
 * capability fails the write.
 */
export function revalidateWrite(
	gates: GateToken,
	state: WriterState,
	purpose: "write" | "retire" = "write",
): CheckedWrite | NsRefusal {
	const { family } = state.route;
	const alias = checkAlias(state.route);
	if (alias) return alias;
	const found = decisionUnderGate(gates, family);
	if (found === undefined) return changed(family.path, "the bound slot's allocation disappeared");
	if (isRefusal(found)) return found;
	const { slot, record } = found;
	const domain = domainUnderGate(gates, family);
	const evidence = [family.path, decisionPath(domain.dir, slot)];
	const mark = record.pendingTreeIntent;
	if (mark) return { kind: "pending-tree-intent", path: family.path, operationId: mark.operationId, dirs: mark.dirs };
	if (record.write) return needsRecovery(family.path, `a ${record.write.kind} is pending at this slot`, evidence);
	// The one retirement of a read-only slot: a committed move's source, which its own move cleanup retires (M.3).
	const movedSource = purpose === "retire" && record.disposition === "read-only" && isCommittedMoveSource(record);
	if (record.disposition !== "active" && !movedSource) {
		return changed(family.path, `the slot is ${record.disposition}`);
	}
	const capability =
		purpose === "write" && record.capability ? capabilityStateRefusal(family.path, record.capability) : undefined;
	if (capability) return capability;
	const receipt = state.receipt;
	const current =
		record.incarnation === receipt.incarnation &&
		record.installation?.id === receipt.installation &&
		record.version !== undefined &&
		sameProof(record.version, receipt.version);
	if (!current)
		return changed(family.path, "the decision record no longer holds this binding's installation and version");
	const name = nameState(family.path);
	if (isRefusal(name)) return name;
	if (!name.present || !name.regular || !sameIdentity(name.identity, state.identity)) {
		return changed(family.path, "the name no longer holds the bound file");
	}
	if (Number(fs.fstatSync(state.fd!, { bigint: true }).size) !== receipt.version.length) {
		return needsRecovery(
			family.path,
			"the journal's length is not its confirmed version: a write outside the protocol",
			evidence,
		);
	}
	return { slot, record, domain, evidence };
}

/** The bytes after `proof`'s last complete block, read through `fd`; `undefined` when they do not hash to its tail. */
function readTail(fd: number, proof: ByteProof): Uint8Array | undefined {
	const length = proof.length % PROOF_BLOCK_BYTES;
	const tail = new Uint8Array(length);
	let read = 0;
	while (read < length) {
		const got = fs.readSync(fd, tail, read, length - read, proof.length - length + read);
		if (got === 0) return undefined;
		read += got;
	}
	return sha256(tail) === proof.tail ? tail : undefined;
}

function readExtent(fd: number, offset: number, length: number): Uint8Array | undefined {
	const bytes = new Uint8Array(length);
	let read = 0;
	while (read < length) {
		const got = fs.readSync(fd, bytes, read, length - read, offset + read);
		if (got === 0) return undefined;
		read += got;
	}
	return bytes;
}

/**
 * After the write: the file is `size` long and its changed extent holds exactly the intended bytes. A read that throws
 * is its refusal at `file`, so the caller can name it.
 */
function spanHolds(fd: number, file: string, extent: WriteExtent, size: number): boolean | NsRefusal {
	try {
		if (Number(fs.fstatSync(fd, { bigint: true }).size) !== size) return false;
		const bytes = readExtent(fd, extent.offset, extent.length);
		return bytes !== undefined && sha256(bytes) === extent.digest;
	} catch (error) {
		return ioRefusal(file, error);
	}
}

/**
 * After a rollback: the file is the predecessor's length again and ends in its confirmed last block. A read that
 * throws is its refusal at `file`.
 */
function rolledBack(fd: number, file: string, offset: number, predecessor: ByteProof): boolean | NsRefusal {
	try {
		return Number(fs.fstatSync(fd, { bigint: true }).size) === offset && readTail(fd, predecessor) !== undefined;
	} catch (error) {
		return ioRefusal(file, error);
	}
}

/** ` (<refusal>)` for a check that could not read the file, else nothing. */
function unreadNote(held: boolean | NsRefusal): string {
	return isRefusal(held) ? ` (${describeRefusal(held)})` : "";
}

type WriteOutcome =
	| { readonly kind: "written" }
	| { readonly kind: "short"; readonly written: number }
	| { readonly kind: "failed"; readonly error: unknown };

/** The positioned write of `bytes` at `position` through the pinned descriptor, flushed. */
function writeExtent(fd: number, bytes: Uint8Array, position: number): WriteOutcome {
	const write =
		journalNsHooks().journalWrite ??
		((handle: number, buffer: Uint8Array, offset: number, length: number, at: number) =>
			fs.writeSync(handle, buffer, offset, length, at));
	let written = 0;
	try {
		while (written < bytes.length) {
			const want = bytes.length - written;
			const got = write(fd, bytes, written, want, position + written);
			// A short count is an uncertain outcome: the write stays pending until it is proved (W1).
			if (got < want) return { kind: "short", written: written + Math.max(0, got) };
			written += got;
		}
		fs.fsyncSync(fd);
	} catch (error) {
		return { kind: "failed", error };
	}
	return { kind: "written" };
}

/** The end of the last complete record in `bytes` written at `offset` (the predecessor's end when it holds none). */
function recordBoundary(bytes: Uint8Array, offset: number): number {
	const last = bytes.lastIndexOf(0x0a);
	return last < 0 ? offset : offset + last + 1;
}

/** Commit the pending write intent `intent` on a revalidated record. */
function commitIntent(checked: CheckedWrite, intent: WriteIntent): DecisionRecord | NsRefusal {
	const { domain, slot, record } = checked;
	return writeDecision(domain, slot, record, { ...bodyOf(record), write: intent }, intent.operationId);
}

/** Settle a write whose new bytes were verified; the binding's receipt reads the committed version. */
function settleWrite(
	state: WriterState,
	checked: CheckedWrite,
	pending: DecisionRecord,
	intent: WriteIntent,
): DecisionRecord | NsRefusal {
	const { family } = state.route;
	const settled = writeDecision(
		checked.domain,
		checked.slot,
		pending,
		settledWriteBody(pending, intent),
		intent.operationId,
	);
	if (isRefusal(settled)) {
		const why = refusedWriteReason(checked.domain, checked.slot, pending, intent.operationId, settled, {
			subject: `the ${intent.kind}`,
			done: "settled",
			step: "settle",
			notInstalled: `the ${intent.kind} is not settled (${describeRefusal(settled)})`,
		});
		return needsRecovery(family.path, why, checked.evidence);
	}
	state.receipt = bindingReceiptOf(family, settled);
	return settled;
}

/**
 * Cancel a write that failed with `failed` and whose bytes were rolled back; the binding's receipt reads the new
 * revision. Returns `failed`, or `needs-recovery` naming both errors when the cancellation itself is refused, with the
 * record read back: a cancellation installed before its flush failed is cancelled with its durability not confirmed.
 */
function cancelWrite(
	state: WriterState,
	checked: CheckedWrite,
	pending: DecisionRecord,
	intent: WriteIntent,
	failed: NsRefusal,
): NsRefusal {
	const cancelled = writeDecision(
		checked.domain,
		checked.slot,
		pending,
		clearedWriteBody(pending),
		intent.operationId,
	);
	if (isRefusal(cancelled)) {
		const after = `the ${intent.kind} failed (${describeRefusal(failed)})`;
		const why = refusedWriteReason(checked.domain, checked.slot, pending, intent.operationId, cancelled, {
			subject: `the rolled-back ${intent.kind}`,
			done: "cancelled",
			step: "cancellation",
			notInstalled: `the rolled-back ${intent.kind} is not cancelled (${describeRefusal(cancelled)}) after ${after}`,
			after,
		});
		return needsRecovery(state.route.family.path, why, checked.evidence);
	}
	state.receipt = bindingReceiptOf(state.route.family, cancelled);
	return failed;
}

function appendUnderGate(gates: GateToken, state: WriterState, bytes: Uint8Array): MutationReceipt | NsRefusal {
	const checked = revalidateWrite(gates, state);
	if (isRefusal(checked)) return checked;
	const { family } = state.route;
	const fd = state.fd!;
	const predecessor = state.receipt.version;
	const offset = predecessor.length;
	const tail = readTail(fd, predecessor);
	if (!tail)
		return needsRecovery(family.path, "the journal's last block is not its confirmed version", checked.evidence);
	const operationId = newId();
	const intent: WriteIntent = {
		operationId,
		kind: "append",
		predecessor,
		successor: extendProof(predecessor, tail, bytes),
		extent: { offset, length: bytes.length, digest: sha256(bytes) },
	};
	const pending = commitIntent(checked, intent);
	if (isRefusal(pending)) return pending;
	journalNsHooks().afterWritePending?.(family.path);
	const outcome = writeExtent(fd, bytes, offset);
	if (outcome.kind === "short") {
		const reason = `a short write left the append pending (${outcome.written} of ${bytes.length} bytes)`;
		return needsRecovery(family.path, reason, checked.evidence);
	}
	if (outcome.kind === "failed") {
		const failed = ioRefusal(family.path, outcome.error);
		const appendFailed = `the append failed (${describeRefusal(failed)})`;
		// Roll back only this append's own bytes, through its descriptor, under the same gate: every byte beyond the
		// predecessor must be a prefix of them, else another writer's bytes are there and the slot needs recovery. A
		// descriptor that fails here leaves the append pending: that is `needs-recovery` too, never an exception.
		try {
			const beyond = Number(fs.fstatSync(fd, { bigint: true }).size) - offset;
			const found = beyond >= 0 && beyond <= bytes.length ? readExtent(fd, offset, beyond) : undefined;
			if (!found || !Buffer.from(found).equals(Buffer.from(bytes.subarray(0, beyond)))) {
				const why = `${appendFailed}, and bytes beyond the failed append are not its own`;
				return needsRecovery(family.path, why, checked.evidence);
			}
			fs.ftruncateSync(fd, offset);
			fs.fsyncSync(fd);
		} catch (error) {
			const why = `${appendFailed} and was not rolled back (${describeRefusal(ioRefusal(family.path, error))})`;
			return needsRecovery(family.path, why, checked.evidence);
		}
		const back = rolledBack(fd, family.path, offset, predecessor);
		if (back !== true) {
			const why = `${appendFailed}, and its rollback could not be verified${unreadNote(back)}`;
			return needsRecovery(family.path, why, checked.evidence);
		}
		return cancelWrite(state, checked, pending, intent, failed);
	}
	journalNsHooks().afterWriteBytes?.(family.path);
	const held = spanHolds(fd, family.path, intent.extent!, intent.successor.length);
	if (held !== true) {
		return needsRecovery(
			family.path,
			`the appended bytes could not be verified${unreadNote(held)}; the append stays pending`,
			checked.evidence,
		);
	}
	const settled = settleWrite(state, checked, pending, intent);
	if (isRefusal(settled)) return settled;
	return {
		__brand: "MutationReceipt",
		key: family.path,
		incarnation: settled.incarnation!,
		mutationId: operationId,
		predecessor,
		committed: intent.successor,
		recordBoundary: recordBoundary(bytes, offset),
	};
}

/**
 * Append `bytes` to the bound journal under the gate set of the binding's route: revalidate, append-pending record
 * (intended extent and digest), positioned write through the pinned descriptor, verification of the new span,
 * settlement. A failed revalidation returns `changed` (or `needs-recovery` for a write outside the protocol) and
 * writes nothing, also under a caller's covering token. Inside a commit it uses the commit's token when it covers
 * the route (no second gate); a token that does not is a usage error. A marked record returns `pending-tree-intent`.
 * A failure truncates only its own bytes; a short write stays pending.
 */
export function appendOwned(writer: WriterBinding, bytes: Uint8Array): MutationReceipt | NsRefusal {
	if (bytes.length === 0) throw usage("an append needs bytes");
	const state = liveWriterState(writer);
	if (isRefusal(state)) return state;
	return resolvingOnce(state, () => underRouteGates(state, gates => appendUnderGate(gates, state, bytes)));
}

/**
 * A direct child write resolves pending authority first (design L1.4, Part D "A direct child write"): on a marked
 * record it releases its gates, resolves the intent outside every gate and runs once more from the start. A write
 * inside a caller's commit never resolves (that commit's `withGatesResolving` does).
 */
function resolvingOnce<T>(state: WriterState, run: () => T | NsRefusal): T | NsRefusal {
	const first = run();
	if (!isRefusal(first) || first.kind !== "pending-tree-intent" || ambientGateToken()) return first;
	const resolved = resolvePendingIntent(first, routeTargets(state.route));
	if (isUnknown(resolved)) return unknownAsRecovery(resolved, state.route.family.path);
	if (resolved !== "resolved") return resolved;
	return run();
}

/** Whether `bytes` is one whole title slot line (`parseTitleSlotLine`, newline last). */
function isTitleSlotLine(bytes: Uint8Array): boolean {
	if (bytes.length === 0 || bytes[bytes.length - 1] !== 0x0a || bytes.indexOf(0x0a) !== bytes.length - 1) return false;
	return parseTitleSlotLine(new TextDecoder().decode(bytes.subarray(0, -1))) !== undefined;
}

/** One pass over the confirmed bytes: their proof as they are, and as they are with `edit` laid over them. */
interface EditedProofs {
	readonly before: ByteProof;
	readonly after: ByteProof;
	readonly previous: string;
}

function streamEdited(
	fd: number,
	length: number,
	edit: { offset: number; bytes: Uint8Array },
): EditedProofs | undefined {
	const before = ProofBuilder.start();
	const after = ProofBuilder.start();
	const old = createHash("sha256");
	const buffer = new Uint8Array(PROOF_BLOCK_BYTES);
	const end = edit.offset + edit.bytes.length;
	let position = 0;
	while (position < length) {
		const want = Math.min(PROOF_BLOCK_BYTES, length - position);
		const got = fs.readSync(fd, buffer, 0, want, position);
		if (got === 0) return undefined;
		const chunk = buffer.subarray(0, got);
		before.push(chunk);
		const from = Math.max(edit.offset, position);
		const to = Math.min(end, position + got);
		if (from < to) {
			old.update(chunk.subarray(from - position, to - position));
			const patched = Uint8Array.from(chunk);
			patched.set(edit.bytes.subarray(from - edit.offset, to - edit.offset), from - position);
			after.push(patched);
		} else {
			after.push(chunk);
		}
		position += got;
	}
	return { before: before.finish(), after: after.finish(), previous: old.digest("hex") };
}

function titleUnderGate(
	gates: GateToken,
	state: WriterState,
	edit: { offset: number; bytes: Uint8Array },
	proofs: EditedProofs,
): MutationReceipt | NsRefusal {
	const checked = revalidateWrite(gates, state);
	if (isRefusal(checked)) return checked;
	const slot = { path: state.route.family.path, dir: state.route.family.dir, slotId: checked.slot.slotId };
	const captured = captureRefusal(slot, checked.record.incarnation);
	if (captured) return captured;
	const { family } = state.route;
	const fd = state.fd!;
	const predecessor = state.receipt.version;
	if (!sameProof(proofs.before, predecessor)) {
		return changed(family.path, "the confirmed version moved while the title edit was proved");
	}
	const previousBytes = readExtent(fd, edit.offset, edit.bytes.length);
	if (!previousBytes || sha256(previousBytes) !== proofs.previous) {
		return needsRecovery(family.path, "the title bytes changed outside the protocol", checked.evidence);
	}
	if (!isTitleSlotLine(previousBytes))
		return changed(family.path, "the journal starts with no title slot of this length");
	const operationId = newId();
	const extent: WriteExtent = {
		offset: edit.offset,
		length: edit.bytes.length,
		digest: sha256(edit.bytes),
		previous: proofs.previous,
	};
	const intent: WriteIntent = { operationId, kind: "title", predecessor, successor: proofs.after, extent };
	const pending = commitIntent(checked, intent);
	if (isRefusal(pending)) return pending;
	journalNsHooks().afterWritePending?.(family.path);
	const outcome = writeExtent(fd, edit.bytes, edit.offset);
	if (outcome.kind === "short") {
		return needsRecovery(
			family.path,
			`a short write left the title edit pending (${outcome.written} bytes)`,
			checked.evidence,
		);
	}
	if (outcome.kind === "failed") {
		const failed = ioRefusal(family.path, outcome.error);
		const editFailed = `the title edit failed (${describeRefusal(failed)})`;
		// Put back only the title bytes this edit replaced, through its descriptor.
		const restored = writeExtent(fd, previousBytes, edit.offset);
		if (restored.kind !== "written") {
			const how =
				restored.kind === "failed"
					? describeRefusal(ioRefusal(family.path, restored.error))
					: `a short write of ${restored.written} of ${previousBytes.length} bytes`;
			return needsRecovery(family.path, `${editFailed} and was not rolled back (${how})`, checked.evidence);
		}
		const back = spanHolds(fd, family.path, { ...extent, digest: proofs.previous }, predecessor.length);
		if (back !== true) {
			const why = `${editFailed}, and its rollback could not be verified${unreadNote(back)}`;
			return needsRecovery(family.path, why, checked.evidence);
		}
		return cancelWrite(state, checked, pending, intent, failed);
	}
	journalNsHooks().afterWriteBytes?.(family.path);
	const held = spanHolds(fd, family.path, extent, predecessor.length);
	if (held !== true) {
		return needsRecovery(
			family.path,
			`the title bytes could not be verified${unreadNote(held)}; the edit stays pending`,
			checked.evidence,
		);
	}
	const settled = settleWrite(state, checked, pending, intent);
	if (isRefusal(settled)) return settled;
	return {
		__brand: "MutationReceipt",
		key: family.path,
		incarnation: settled.incarnation!,
		mutationId: operationId,
		predecessor,
		committed: intent.successor,
		recordBoundary: predecessor.length,
	};
}

/**
 * In-place title-slot edit of the same byte length, pending and settled as an append. The successor proof is
 * streamed from the pinned descriptor before the gate, together with a proof of the current bytes, which must be the
 * confirmed version. Fenced while a snapshot of this binding is open (`busy`).
 */
export function updateTitleOwned(
	writer: WriterBinding,
	edit: { readonly offset: number; readonly bytes: Uint8Array },
): MutationReceipt | NsRefusal {
	const state = liveWriterState(writer);
	if (isRefusal(state)) return state;
	const length = state.receipt.version.length;
	if (edit.offset !== 0 || edit.bytes.length > length || !isTitleSlotLine(edit.bytes)) {
		throw usage("a title edit replaces the journal's first line, a title slot, by a title slot of the same length");
	}
	const file = state.route.family.path;
	if (state.snapshots > 0) return { kind: "busy", path: file };
	const proofs = streamEdited(state.fd!, length, { offset: edit.offset, bytes: edit.bytes });
	if (!proofs || !sameProof(proofs.before, state.receipt.version)) {
		return needsRecovery(file, "the journal's bytes are not its confirmed version", [file]);
	}
	const plain = { offset: edit.offset, bytes: edit.bytes };
	return resolvingOnce(state, () => underRouteGates(state, gates => titleUnderGate(gates, state, plain, proofs)));
}

/**
 * Rename the sealed successor `from` onto the binding's own name `to`. Where the host refuses a rename onto a name a
 * process still holds open ({@link renameNeedsClosedTarget}), the binding's descriptor is closed first and the
 * predecessor is pinned again when the rename throws, so a replacement that did not run leaves the binding as it was.
 * The caller closes the descriptor the binding keeps here when the replacement settles. A rename that throws is
 * returned as its error, with the refusal of the predecessor's new pin when that fails too.
 */
function replaceHeldName(
	state: WriterState,
	from: string,
	to: string,
): { readonly error: unknown; readonly repin?: NsRefusal } | undefined {
	if (!renameNeedsClosedTarget()) {
		try {
			renameOverSealed(from, to);
		} catch (error) {
			return { error };
		}
		return undefined;
	}
	const held = state.fd;
	state.fd = undefined;
	if (held !== undefined) fs.closeSync(held);
	try {
		renameOverSealed(from, to);
	} catch (error) {
		const again = pinWritable(to, state.identity);
		if (isRefusal(again)) return { error, repin: again };
		state.fd = again;
		return { error };
	}
	return undefined;
}

/**
 * W1.4: under a token covering the binding's route, a prepared intent (predecessor and successor evidence, the
 * protected stage) is committed, the sealed successor replaces the exact predecessor, the publication is verified and
 * the new installation settles. `expected` is the version the body was computed from; any change since is
 * `changed`. The binding's descriptor moves to the successor; the predecessor's is closed.
 */
export function replaceOwned(
	gates: GateToken,
	writer: WriterBinding,
	successor: SealedStage,
	expected: ByteProof,
): BindingReceipt | NsRefusal {
	const state = liveWriterState(writer);
	if (isRefusal(state)) return state;
	const { family } = state.route;
	if (!routeTargets(state.route).every(target => gateCovers(gates, target))) {
		throw usage(`the gate token does not cover the route of ${family.path}`);
	}
	if (state.snapshots > 0) return { kind: "busy", path: family.path };
	const checked = revalidateWrite(gates, state);
	if (isRefusal(checked)) return checked;
	const slot = { path: family.path, dir: family.dir, slotId: checked.slot.slotId };
	const captured = captureRefusal(slot, checked.record.incarnation);
	if (captured) return captured;
	if (!sameProof(expected, state.receipt.version)) {
		return changed(family.path, "the owner version changed since the successor was computed");
	}
	const stage = checkSealedStage(family, successor);
	if (isRefusal(stage)) return stage;
	const readFd = stage.readFd;
	if (readFd === undefined) throw usage("a sealed stage keeps its pinned descriptor");
	const header = headerSessionId(readFd, successor.proof.length, stage.file, "stage");
	if (isRefusal(header)) return header;
	if (header !== state.sessionId)
		return changed(family.path, `the successor names session ${header}, not ${state.sessionId}`);
	const operationId = newId();
	const installation: Installation = {
		id: newId(),
		kind: "journal",
		reason: "replace",
		identity: successor.identity,
		proof: successor.proof,
	};
	const intent: WriteIntent = {
		operationId,
		kind: "replace",
		predecessor: expected,
		successor: successor.proof,
		installation,
		stage: { path: stage.file, identity: successor.identity },
	};
	const pending = commitIntent(checked, intent);
	if (isRefusal(pending)) return pending;
	journalNsHooks().afterWritePending?.(family.path);
	// The sealed successor replaces the exact predecessor in one rename. The predecessor is sealed, and a host with a
	// read-only attribute refuses a rename onto a sealed name; the same host also refuses a rename onto a name this
	// process still holds open, so the binding's own descriptor is closed across the rename and pinned again when the
	// rename does not happen.
	const refused = replaceHeldName(state, stage.file, family.path);
	if (refused) {
		const failed = ioRefusal(family.path, refused.error);
		if (state.fd === undefined) {
			releaseState(state);
			const repin = refused.repin ? ` (${describeRefusal(refused.repin)})` : "";
			const why =
				`the replacement did not run (${describeRefusal(failed)}) and the binding could not hold its ` +
				`predecessor again${repin}`;
			return needsRecovery(family.path, why, checked.evidence);
		}
		return cancelWrite(state, checked, pending, intent, failed);
	}
	journalNsHooks().afterRename?.(family.path);
	const installed = journalNsNative().identity(family.path, false);
	const single = fs.lstatSync(family.path, { bigint: true, throwIfNoEntry: false })?.nlink === 1n;
	if (!installed || installed.kind !== "file" || !sameIdentity(installed, successor.identity) || !single) {
		return needsRecovery(family.path, "the replacement could not be verified; it stays pending", checked.evidence);
	}
	const settled = writeDecision(
		checked.domain,
		checked.slot,
		pending,
		settledWriteBody(pending, intent),
		operationId,
		journalNsHooks().afterDecisionCommit,
	);
	if (isRefusal(settled)) {
		const why = refusedWriteReason(checked.domain, checked.slot, pending, operationId, settled, {
			subject: "the replacement",
			done: "settled",
			step: "settle",
			notInstalled: `the replacement is not settled (${describeRefusal(settled)})`,
		});
		return needsRecovery(family.path, why, checked.evidence);
	}
	// Old descriptors are invalidated: the binding's descriptor moves to the successor.
	const old = state.fd;
	state.fd = undefined;
	if (old !== undefined) fs.closeSync(old);
	state.identity = successor.identity;
	state.receipt = bindingReceiptOf(family, settled);
	const fd = pinWritable(family.path, successor.identity);
	if (isRefusal(fd)) {
		releaseState(state);
		const why = `the replacement settled but the binding could not pin it (${describeRefusal(fd)})`;
		return needsRecovery(family.path, why, [family.path]);
	}
	state.fd = fd;
	return state.receipt;
}

export interface JournalSnapshot {
	readonly version: ByteProof;
	read(): AsyncIterable<Uint8Array>;
	release(): void;
}

/** The first `length` bytes of `fd`, one whole proof block per chunk (a short read reads on; an early end throws). */
async function* chunksOf(fd: number, length: number): AsyncGenerator<Uint8Array> {
	let position = 0;
	while (position < length) {
		const block = new Uint8Array(Math.min(PROOF_BLOCK_BYTES, length - position));
		let filled = 0;
		while (filled < block.length) {
			const got = await readAt(fd, block.subarray(filled), block.length - filled, position + filled);
			if (got === 0) throw Object.assign(new Error("the snapshot ended early"), { code: "ESHORTREAD" });
			filled += got;
		}
		position += block.length;
		yield block;
	}
}

/** Open `file` read-only without following a final link; it must be `identity`. */
function openPinned(file: string, identity: FileIdentity): number | NsRefusal {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return ioRefusal(file, error);
	}
	if (!sameIdentity(identityOfStat(fs.fstatSync(fd, { bigint: true })), identity)) {
		fs.closeSync(fd);
		return changed(file, "the name holds another file than the one bound");
	}
	return fd;
}

/**
 * Stable bytes of the binding's confirmed version: appends only extend the file, and title edits, replacement,
 * retirement and move of this binding are fenced (`busy`) until `release()`.
 */
export async function snapshot(writer: WriterBinding): Promise<JournalSnapshot | NsRefusal> {
	const state = liveWriterState(writer);
	if (isRefusal(state)) return state;
	const { family } = state.route;
	const opened = await withGatesRetrying(routeTargets(state.route), gates => {
		const checked = revalidateWrite(gates, state);
		if (isRefusal(checked)) return checked;
		const fd = openPinned(family.path, state.identity);
		return isRefusal(fd) ? fd : { fd, version: state.receipt.version };
	});
	if (isRefusal(opened)) return opened;
	if ("kind" in opened) return unknownAsRecovery(opened, family.path);
	state.snapshots++;
	let released = false;
	return {
		version: opened.version,
		// The read proves the version before it yields a byte, as snapshotReadOnly's does: a write after release is
		// never read, not even by a reader that stops early.
		read: () => verifiedChunks(opened.fd, opened.version),
		release() {
			if (released) return;
			released = true;
			state.snapshots--;
			fs.closeSync(opened.fd);
		},
	};
}

/**
 * Streams `version.length` bytes of `fd`, each block only once the version proves it: a first pass proves the whole
 * version and keeps each block's SHA-256, and the second yields a block only while it hashes as it did then. A reader
 * that stops early has read only the version's bytes; bytes that moved throw `ECHANGED` before any of them is yielded.
 */
async function* verifiedChunks(fd: number, version: ByteProof): AsyncGenerator<Uint8Array> {
	const builder = ProofBuilder.start();
	const digests: string[] = [];
	for await (const block of chunksOf(fd, version.length)) {
		builder.push(block);
		digests.push(sha256(block));
	}
	if (!sameProof(builder.finish(), version)) {
		throw Object.assign(new Error("the journal's bytes moved during the snapshot read"), { code: "ECHANGED" });
	}
	let index = 0;
	for await (const block of chunksOf(fd, version.length)) {
		if (sha256(block) !== digests[index++]) {
			throw Object.assign(new Error("the journal's bytes moved during the snapshot read"), { code: "ECHANGED" });
		}
		yield block;
	}
}

/**
 * No lease: the recorded version is pinned under the gate, proved outside it and checked again under it; a version
 * that moved in between, or bytes that are not the recorded version, are `incomplete`. The snapshot's reads verify
 * the proof again and throw if the bytes moved.
 */
export async function snapshotReadOnly(
	file: string,
): Promise<{ kind: "stable"; snapshot: JournalSnapshot } | { kind: "incomplete"; reason: string } | NsRefusal> {
	const family = resolveFamily(file, "read");
	if (isRefusal(family)) return family;
	const pinned = await withGatesRetrying([family], gates => {
		const found = decisionUnderGate(gates, family);
		if (found === undefined) return changed(family.path, "no journal was ever bound at this name");
		if (isRefusal(found)) return found;
		const { record } = found;
		if (record.write || record.disposition !== "active")
			return { incomplete: `the slot is ${record.write ? "writing" : record.disposition}` };
		const fd = openPinned(family.path, record.installation!.identity);
		if (isRefusal(fd)) return fd;
		if (Number(fs.fstatSync(fd, { bigint: true }).size) !== record.version!.length) {
			fs.closeSync(fd);
			return { incomplete: "the file's length is not the recorded version" };
		}
		return { fd, version: record.version!, decisionId: record.decisionId, revision: record.revision };
	});
	if (isRefusal(pinned)) return pinned;
	if ("kind" in pinned) return unknownAsRecovery(pinned, family.path);
	if (pinned.incomplete !== undefined) return { kind: "incomplete", reason: pinned.incomplete };
	let keep = false;
	try {
		const proof = await proofOrRefusal(pinned.fd, pinned.version.length, family.path);
		journalNsHooks().afterSnapshotRead?.(family.path);
		if (isRefusal(proof)) {
			return {
				kind: "incomplete",
				reason: `the file could not be read as the recorded version (${describeRefusal(proof)})`,
			};
		}
		if (!sameProof(proof, pinned.version)) {
			return { kind: "incomplete", reason: "the file's bytes are not the recorded version" };
		}
		const still = await withGatesRetrying([family], gates => {
			const found = decisionUnderGate(gates, family);
			if (found === undefined) return false;
			if (isRefusal(found)) return found;
			return found.record.decisionId === pinned.decisionId && found.record.revision === pinned.revision;
		});
		if (isRefusal(still)) return still;
		if (typeof still === "object") return unknownAsRecovery(still, family.path);
		if (!still) return { kind: "incomplete", reason: "the version moved during the read" };
		keep = true;
		let released = false;
		return {
			kind: "stable",
			snapshot: {
				version: pinned.version,
				read: () => verifiedChunks(pinned.fd, pinned.version),
				release() {
					if (released) return;
					released = true;
					fs.closeSync(pinned.fd);
				},
			},
		};
	} finally {
		if (!keep) fs.closeSync(pinned.fd);
	}
}

/** Same-process handover at a drain boundary: the lease and descriptor move to a new generation; `from` is revoked. */
export function handOverWriter(from: WriterBinding): WriterBinding | NsRefusal {
	const state = liveWriterState(from);
	if (isRefusal(state)) return state;
	if (state.snapshots > 0) return { kind: "busy", path: state.route.family.path };
	const next: WriterState = { ...state, lease: state.lease.handOver(), revoked: undefined, snapshots: 0 };
	state.revoked = "handed-over";
	state.fd = undefined;
	return issue(next);
}

function releaseState(state: WriterState): void {
	if (state.revoked) return;
	state.revoked = "released";
	if (state.fd !== undefined) fs.closeSync(state.fd);
	state.fd = undefined;
	state.lease.release();
	dropSession(state.sessionId);
}

/** Revoke `writer`, close its descriptor and release its slot lease; idempotent. */
export function releaseWriter(writer: WriterBinding): void {
	const state = writers.get(writer);
	if (state) releaseState(state);
}

/** Revoke a binding whose authority moved to another slot (a completed move); its lease is released. */
export function revokeMovedWriter(writer: WriterBinding): void {
	const state = writers.get(writer);
	if (!state || state.revoked) return;
	if (state.fd !== undefined) fs.closeSync(state.fd);
	state.fd = undefined;
	state.revoked = "moved";
	state.lease.release();
	dropSession(state.sessionId);
}

/** The slot a live binding holds the lease of (the live-entry probe's exclusion list). */
export function writerSlot(
	writer: WriterBinding,
): { readonly dirIdentity: FileIdentity; readonly slotId: string } | undefined {
	const state = writers.get(writer);
	if (!state || state.revoked || !state.lease.held) return undefined;
	return { dirIdentity: state.route.family.dirIdentity, slotId: state.lease.slot.slotId };
}
