/**
 * V: a journal's spend summary (`<journal>.spend`, the `session-spend.ts` sidecar) follows a journal version, never an
 * occupied pathname. Every sidecar mutation runs under the journal's gate, after the journal's own publication or
 * write, and goes through a fresh file in the directory's `.omp-ns/tmp` and a rename: a no-replace rename for an absent
 * name, a replacing rename (or an unlink) only over a summary proven to be this journal's. A symlinked, multiply
 * linked, foreign or unreadable sidecar is kept, and spend reads unknown.
 */
import * as fs from "node:fs";
import {
	encodeSpendSidecar,
	SPEND_SIDECAR_BYTES,
	type SpendFileIdentity,
	sidecarJournalState,
	spendSidecarPath,
} from "../session-spend";
import { type BindingReceipt, decisionUnderGate } from "./decision";
import { newId, type RetireRecord } from "./decision-record";
import { createExclusive, fsyncDirectory, identityKey, identityOfStat, O_NOFOLLOW, sameIdentity } from "./domain";
import { errorCode, isRefusal, JournalNsUsageError } from "./errors";
import { type FamilyRef, type GateToken, gateCovers, resolveFamily } from "./gates";
import { nsPath } from "./names";
import { type FileIdentity, journalNsNative } from "./native";
import { type ByteProof, sameProof } from "./proof";
import type { PublishReceipt } from "./publish";

/**
 * What a spend operation did. `publishSpend` returns `published`, `already-valid` or `kept-unknown`; `retireSpend`
 * returns `removed` (it unlinked the proven summary), `absent` (no summary was at the name) or `kept-unknown`.
 */
export type SpendOutcome =
	| { readonly kind: "published" }
	| { readonly kind: "already-valid" }
	| { readonly kind: "removed" }
	| { readonly kind: "absent" }
	| {
			readonly kind: "kept-unknown";
			readonly reason: "occupied-invalid" | "symlink" | "multiply-linked" | "unproven" | "io";
	  };

type KeptReason = Extract<SpendOutcome, { kind: "kept-unknown" }>["reason"];

function kept(reason: KeptReason): SpendOutcome {
	return { kind: "kept-unknown", reason };
}

function isOutcome(value: object): value is SpendOutcome {
	return "kind" in value;
}

/** Rename errors that mean "no no-replace rename here", so a link from the fresh file is tried. */
const RENAME_UNSUPPORTED: Record<string, true> = { ENOTSUP: true, EOPNOTSUPP: true, ENOSYS: true, EINVAL: true };

/** What a receipt says about the journal a summary binds. */
interface JournalFacts {
	readonly family: FamilyRef;
	readonly identity: FileIdentity;
	readonly length: number;
	readonly incarnation?: string;
	readonly installation?: string;
	/**
	 * The receipt's confirmed version (a binding receipt's version, a publish receipt's proof): the record must still hold
	 * exactly this one, so a same-length edit after the receipt leaves it unproven.
	 */
	readonly version: ByteProof;
}

function journalFacts(journal: BindingReceipt | PublishReceipt): JournalFacts | SpendOutcome {
	if (journal.__brand === "BindingReceipt") {
		const { family, identity, version, incarnation, installation } = journal;
		return { family, identity, length: version.length, incarnation, installation, version };
	}
	const family = resolveFamily(journal.path, "read");
	if (isRefusal(family)) return kept(family.kind === "io" ? "io" : "unproven");
	const { identity, proof, incarnation, installation } = journal;
	return { family, identity, length: proof.length, incarnation, installation, version: proof };
}

function requireCovered(gates: GateToken, family: FamilyRef): void {
	if (family.entry !== "journal" && family.entry !== "archive") {
		throw new JournalNsUsageError(`${family.path} is not a journal or an archive: it has no spend summary`);
	}
	if (!gateCovers(gates, family)) throw new JournalNsUsageError(`the gate token does not cover ${family.path}`);
}

/**
 * Under the gate: the journal's state as `fstat` reads it now, when its record still holds the receipt's installation
 * and version with nothing pending, and its name still holds that file at that length. Anything else is unproven.
 */
function currentState(gates: GateToken, facts: JournalFacts): SpendFileIdentity | SpendOutcome {
	const found = decisionUnderGate(gates, facts.family);
	if (isRefusal(found)) return kept(found.kind === "io" ? "io" : "unproven");
	const record = found?.record;
	if (!record || record.write || record.intent) return kept("unproven");
	if (record.disposition !== "active" && record.disposition !== "read-only") return kept("unproven");
	if (facts.installation !== undefined && record.installation?.id !== facts.installation) return kept("unproven");
	if (facts.incarnation !== undefined && record.incarnation !== facts.incarnation) return kept("unproven");
	const version = record.version;
	if (!version || !sameProof(version, facts.version)) return kept("unproven");
	let fd: number;
	try {
		fd = fs.openSync(facts.family.path, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		const code = errorCode(error);
		return kept(code === "ENOENT" || code === "ELOOP" ? "unproven" : "io");
	}
	try {
		const stat = fs.fstatSync(fd, { bigint: true });
		if (!stat.isFile() || !sameIdentity(identityOfStat(stat), facts.identity) || stat.size !== BigInt(facts.length)) {
			return kept("unproven");
		}
		return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
	} catch {
		return kept("io");
	} finally {
		fs.closeSync(fd);
	}
}

/** What is at a sidecar name, read without following it. */
type Occupant =
	| { readonly kind: "absent" }
	| { readonly kind: "kept"; readonly outcome: SpendOutcome }
	| { readonly kind: "file"; readonly identity: FileIdentity; readonly text: string };

function occupant(sidecar: string): Occupant {
	const keep = (reason: KeptReason): Occupant => ({ kind: "kept", outcome: kept(reason) });
	let stat: fs.BigIntStats | undefined;
	try {
		stat = fs.lstatSync(sidecar, { bigint: true, throwIfNoEntry: false });
	} catch {
		return keep("io");
	}
	if (!stat) return { kind: "absent" };
	if (stat.isSymbolicLink()) return keep("symlink");
	if (!stat.isFile()) return keep("occupied-invalid");
	if (stat.nlink > 1n) return keep("multiply-linked");
	let fd: number;
	try {
		fd = fs.openSync(sidecar, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch {
		return keep("io");
	}
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (opened.dev !== stat.dev || opened.ino !== stat.ino) return keep("io");
		const buffer = Buffer.alloc(SPEND_SIDECAR_BYTES + 1);
		const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
		return { kind: "file", identity: identityOfStat(stat), text: buffer.subarray(0, read).toString("latin1") };
	} catch {
		return keep("io");
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Sidecars this process published, by journal slot: the sidecar file, its bytes (a recycled inode with other bytes is
 * not it) and the incarnation it summarized.
 */
const publishedHere = new Map<
	string,
	{ readonly sidecar: FileIdentity; readonly text: string; readonly incarnation: string }
>();

function slotOf(family: FamilyRef): string {
	return `${identityKey(family.dirIdentity)}/${family.slotKey}`;
}

/** A decimal identity field as a number; undefined for a platform whose identity is not decimal. */
function decimal(value: string): bigint | undefined {
	return /^\d+$/.test(value) ? BigInt(value) : undefined;
}

/**
 * Whether the occupant summarizes this journal: a whole sidecar naming the journal's file (its device and inode, in
 * any earlier state), or the exact sidecar file this process published for this incarnation (a replacement moved the
 * journal to a new file since).
 */
function proven(facts: JournalFacts, found: Extract<Occupant, { kind: "file" }>, now?: SpendFileIdentity): boolean {
	const named = sidecarJournalState(found.text);
	const dev = now?.dev ?? decimal(facts.identity.volume);
	const ino = now?.ino ?? decimal(facts.identity.fileId);
	if (named && dev !== undefined && named.dev === dev && named.ino === ino) return true;
	const mine = publishedHere.get(slotOf(facts.family));
	if (mine === undefined || mine.incarnation !== facts.incarnation) return false;
	return sameIdentity(mine.sidecar, found.identity) && mine.text === found.text;
}

/** A no-replace rename of the fresh file onto the sidecar name, or a link where no such rename exists. */
function publishNoReplace(fresh: string, sidecar: string): SpendOutcome {
	const native = journalNsNative();
	try {
		native.renameNoReplace(fresh, sidecar);
		return { kind: "published" };
	} catch (error) {
		const code = errorCode(error);
		if (code === "EEXIST") return kept("occupied-invalid");
		if (!code || !RENAME_UNSUPPORTED[code]) return kept("io");
	}
	try {
		native.link(fresh, sidecar);
		return { kind: "published" };
	} catch (error) {
		return kept(errorCode(error) === "EEXIST" ? "occupied-invalid" : "io");
	}
}

/** Write `text` to a fresh file and rename it onto the sidecar name: without replacement, or over a proven summary. */
function writeSidecar(facts: JournalFacts, sidecar: string, text: string, replace: boolean): SpendOutcome {
	const fresh = nsPath(facts.family.dir, "tmp", `spend-${newId()}`);
	let identity: FileIdentity;
	try {
		identity = createExclusive(fresh, text);
	} catch {
		return kept("io");
	}
	try {
		let outcome: SpendOutcome = { kind: "published" };
		if (replace) fs.renameSync(fresh, sidecar);
		else outcome = publishNoReplace(fresh, sidecar);
		if (outcome.kind !== "published") return outcome;
		fsyncDirectory(facts.family.dir);
		if (facts.incarnation !== undefined) {
			publishedHere.set(slotOf(facts.family), { sidecar: identity, text, incarnation: facts.incarnation });
		}
		return outcome;
	} catch {
		return kept("io");
	} finally {
		fs.rmSync(fresh, { force: true });
	}
}

/**
 * Binds the sidecar to the journal's state as fstat reads it under the journal's gate, after the journal's own rename
 * or link. authority "fresh": no-replace only (an occupant that is not exactly this summary is kept). authority
 * "owner": also replaces a summary that validated against this journal (it names the journal's file) or that this
 * process published for this incarnation, through a fresh file and a rename, never a positioned write. A receipt the
 * journal moved past is `unproven`; a sidecar that is a link of any kind is kept (`symlink`, `multiply-linked`).
 */
export function publishSpend(
	gates: GateToken,
	journal: BindingReceipt | PublishReceipt,
	cost: number,
	authority: "fresh" | "owner",
): SpendOutcome {
	const facts = journalFacts(journal);
	if (isOutcome(facts)) return facts;
	requireCovered(gates, facts.family);
	const now = currentState(gates, facts);
	if (isOutcome(now)) return now;
	const text = encodeSpendSidecar(cost, now);
	if (text === undefined) throw new JournalNsUsageError(`a spend summary cannot hold the cost ${cost}`);
	const sidecar = spendSidecarPath(facts.family.path);
	const found = occupant(sidecar);
	if (found.kind === "kept") return found.outcome;
	if (found.kind === "file") {
		if (found.text === text) return { kind: "already-valid" };
		if (authority === "fresh") return kept("occupied-invalid");
		if (!proven(facts, found, now)) return kept("unproven");
	}
	return writeSidecar(facts, sidecar, text, found.kind === "file");
}

/** Under the gate: the slot settled exactly this retirement of the receipt's incarnation, and its file is gone. */
function retiredUnder(gates: GateToken, facts: JournalFacts, retirement: RetireRecord): SpendOutcome | undefined {
	const found = decisionUnderGate(gates, facts.family);
	if (isRefusal(found)) return kept(found.kind === "io" ? "io" : "unproven");
	const retired = found?.record.retired;
	if (!retired || retired.operationId !== retirement.operationId || retired.incarnation !== retirement.incarnation) {
		return kept("unproven");
	}
	if (retirement.incarnation !== facts.incarnation) return kept("unproven");
	const at = journalNsNative().identity(facts.family.path, false);
	if (at && sameIdentity(at, facts.identity)) return kept("unproven");
	return undefined;
}

/**
 * Removes the journal's summary only when it is proven this journal's, as {@link publishSpend} proves it: after the
 * settled retirement `authority` of the receipt's incarnation (the sidecar names the retired file, or this process
 * published it), or by the owner whose receipt is still the journal's current version. `removed`: the summary's name
 * was unlinked. `absent`: no summary was at the name. Anything else is kept (`kept-unknown`).
 */
export function retireSpend(
	gates: GateToken,
	journal: BindingReceipt,
	authority: RetireRecord | "owner",
): SpendOutcome {
	const facts = journalFacts(journal);
	if (isOutcome(facts)) return facts;
	requireCovered(gates, facts.family);
	let now: SpendFileIdentity | undefined;
	if (authority === "owner") {
		const state = currentState(gates, facts);
		if (isOutcome(state)) return state;
		now = state;
	} else {
		const refusal = retiredUnder(gates, facts, authority);
		if (refusal) return refusal;
	}
	const sidecar = spendSidecarPath(facts.family.path);
	const found = occupant(sidecar);
	if (found.kind === "absent") return { kind: "absent" };
	if (found.kind === "kept") return found.outcome;
	if (!proven(facts, found, now)) return kept("unproven");
	try {
		fs.unlinkSync(sidecar);
		fsyncDirectory(facts.family.dir);
	} catch (error) {
		return errorCode(error) === "ENOENT" ? { kind: "absent" } : kept("io");
	}
	const mine = publishedHere.get(slotOf(facts.family));
	if (mine && sameIdentity(mine.sidecar, found.identity)) publishedHere.delete(slotOf(facts.family));
	return { kind: "removed" };
}
