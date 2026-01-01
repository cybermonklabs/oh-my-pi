/**
 * A session's own spend, which its writer publishes with every write of its journal, so a parent reads a worker's
 * total without reading the worker's transcript ({@link SessionStorage.readSpend}).
 *
 * A writer passes a {@link SessionSpend} with each write: its direct cost and the journal's byte length it expects
 * after the write. Each store keeps it beside the journal's bytes, never in them (no reader of any build meets it),
 * bound to what identifies the write it came with: file storage in a sidecar bound to the journal's device, inode,
 * size, modification and change times; SQL storage in a row bound to the session row's `byte_len` and `mtime_ms`;
 * Redis storage in a field bound
 * to the key's length and its generation. A summary that does not match the journal stored now (none, torn, or a
 * write since by another writer or an older build) reads as unknown, never as a stale total.
 */
import type { UsageStatistics } from "./session-entries";

/** What a writer publishes with a write of its journal. */
export interface SessionSpend {
	/**
	 * The session's direct spend in USD through the entries the write ends with: its usage, each origin
	 * (`copyOf ?? id`) once, less the spend its completed `task` results carry (the children's own, which their own
	 * journals publish).
	 */
	readonly cost: number;
	/** The journal's byte length after the write, as the writer counts it. */
	readonly size: number;
}

/**
 * The direct spend `usage` holds ({@link SessionSpend.cost}): `cost - subagentCost`, as the Agent Hub shows a live
 * session's (agent-hub-projection.ts `readSessionDirectCost`); undefined when either is not a finite number.
 */
export function directSpendOf(usage: UsageStatistics): number | undefined {
	const { cost, subagentCost } = usage;
	if (!Number.isFinite(cost) || !Number.isFinite(subagentCost)) return undefined;
	return Math.max(0, cost - subagentCost);
}

/** Largest byte length a summary can bind: 12 hex digits. */
const MAX_SPEND_SIZE = 0xffff_ffff_ffff;

function costHex(cost: number): string {
	const bits = Buffer.alloc(8);
	bits.writeDoubleBE(cost);
	return bits.toString("hex");
}

function hexCost(hex: string): number | undefined {
	const cost = Buffer.from(hex, "hex").readDoubleBE(0);
	return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

function spendFits(spend: SessionSpend): boolean {
	const { cost, size } = spend;
	return Number.isFinite(cost) && cost >= 0 && Number.isSafeInteger(size) && size >= 0 && size <= MAX_SPEND_SIZE;
}

/** Characters of {@link encodeSpendSummary} text. */
export const SPEND_SUMMARY_CHARS = 32;
const SUMMARY_FORMAT = /^s1:([0-9a-f]{16}):([0-9a-f]{12})$/;

/**
 * `spend` as the text SQL and Redis storage keep: `s1:<cost: its float64 bits, 16 hex digits>:<size, 12 hex
 * digits>`, {@link SPEND_SUMMARY_CHARS} characters, exact for every cost. Undefined for a spend it cannot hold
 * (a cost that is not finite and not negative, a size that is not a whole number up to 2^48 - 1).
 */
export function encodeSpendSummary(spend: SessionSpend): string | undefined {
	if (!spendFits(spend)) return undefined;
	return `s1:${costHex(spend.cost)}:${spend.size.toString(16).padStart(12, "0")}`;
}

/** The spend {@link encodeSpendSummary} wrote as `text`; undefined for anything else. */
export function decodeSpendSummary(text: unknown): SessionSpend | undefined {
	if (typeof text !== "string") return undefined;
	const match = SUMMARY_FORMAT.exec(text);
	if (!match) return undefined;
	const cost = hexCost(match[1]!);
	return cost === undefined ? undefined : { cost, size: Number.parseInt(match[2]!, 16) };
}

/** The file whose bytes are the summary of the file journal `journal`: beside it, `.spend` added to its name. */
export function spendSidecarPath(journal: string): string {
	return `${journal}.spend`;
}

/** Bytes of a file journal's sidecar ({@link encodeSpendSidecar}). */
export const SPEND_SIDECAR_BYTES = 118;
const SIDECAR_FORMAT =
	/^spend1 ([0-9a-f]{16}) ([0-9a-f]{16}) ([0-9a-f]{16}) ([0-9a-f]{16}) ([0-9a-f]{16}) ([0-9a-f]{16}) ([0-9a-f]{8})\n$/;

/**
 * What identifies a file journal's state for its sidecar, as `fstat` with `bigint` gives it: the file (device and
 * inode), its length, and its modification and change times in nanoseconds. A replacement by rename moves the
 * inode; any write to the file, of any length and by any writer, moves its change time, which no writer can set
 * back (`utimes` sets the modification time and moves the change time too); a rename or a link of the journal moves
 * its change time as well, so the storage binds the sidecar again after its own.
 */
export interface SpendFileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
}

function crcHex(text: string): string {
	return (Bun.hash.crc32(text) >>> 0).toString(16).padStart(8, "0");
}

function u64Hex(value: bigint): string | undefined {
	return value >= 0n && value <= 0xffff_ffff_ffff_ffffn ? value.toString(16).padStart(16, "0") : undefined;
}

function identityFields(file: SpendFileIdentity): Array<string | undefined> {
	return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(u64Hex);
}

/**
 * A file journal's sidecar: `spend1 <cost> <dev> <ino> <size> <mtime ns> <ctime ns> <crc32 of what precedes>` and a
 * newline, {@link SPEND_SIDECAR_BYTES} ASCII bytes, binding `cost` to the journal state `file`. Undefined for a cost
 * or an identity it cannot hold.
 */
export function encodeSpendSidecar(cost: number, file: SpendFileIdentity): string | undefined {
	if (!Number.isFinite(cost) || cost < 0) return undefined;
	const fields = identityFields(file);
	if (fields.some(field => field === undefined)) return undefined;
	const body = `spend1 ${costHex(cost)} ${fields.join(" ")}`;
	return `${body} ${crcHex(body)}\n`;
}

/**
 * The cost a sidecar's bytes `text` publish for the journal state `file` (its `fstat` now): defined only when `text`
 * is a whole sidecar ({@link encodeSpendSidecar}) whose crc holds and that names that same state.
 */
export function spendFromSidecar(text: string, file: SpendFileIdentity): number | undefined {
	const match = SIDECAR_FORMAT.exec(text);
	if (!match) return undefined;
	if (crcHex(text.slice(0, -10)) !== match[7]) return undefined;
	const named = identityFields(file);
	for (let field = 0; field < named.length; field++) if (named[field] !== match[field + 2]) return undefined;
	return hexCost(match[1]!);
}

/**
 * The journal state a whole sidecar's bytes `text` name ({@link encodeSpendSidecar}, crc holding), whatever the
 * journal's state is now; undefined for anything else. The journal-name module reads it to decide whether an
 * occupied sidecar summarizes this journal (its device and inode) before it replaces or removes the name.
 */
export function sidecarJournalState(text: string): SpendFileIdentity | undefined {
	const match = SIDECAR_FORMAT.exec(text);
	if (!match || crcHex(text.slice(0, -10)) !== match[7] || hexCost(match[1]!) === undefined) return undefined;
	const [dev, ino, size, mtimeNs, ctimeNs] = match.slice(2, 7).map(hex => BigInt(`0x${hex}`));
	return { dev: dev!, ino: ino!, size: size!, mtimeNs: mtimeNs!, ctimeNs: ctimeNs! };
}

/** Whether two states of a journal are one file at one length: the same device, inode and size. */
export function sameJournalLength(a: SpendFileIdentity, b: SpendFileIdentity): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size;
}

/**
 * Whether two readings of a journal are the same file in the same state: every field the sidecar binds. A write of
 * any length by any writer moves the change time, which no writer can set back, so two equal readings taken either
 * side of a copy prove the bytes copied in between are the bytes the earlier reading's summary names.
 */
export function sameJournalState(a: SpendFileIdentity, b: SpendFileIdentity): boolean {
	return sameJournalLength(a, b) && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
