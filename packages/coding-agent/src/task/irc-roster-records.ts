/**
 * The IRC peer roster records of a subagent's transcript, one per prompt block its builds rendered, and the core session
 * reducer a warm revive reads them through ({@link ircRostersReducer}): its state keeps the blocks recorded most
 * recently and a filter of the keys that left them, so a revive of a session read from its newest compaction on reads no
 * older entry for them.
 */
import { createHash } from "node:crypto";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import { pastReducerBound, type SessionReducer } from "../session/session-reducers";
import type { IrcPeerRosterData } from "./subagent-session-options";

/**
 * Custom transcript entry recording the peer roster a subagent's prompt block shows, so the builds of a warm
 * revive render that block again from the transcript rather than from a copy kept in memory while parked.
 * Custom entries never enter the model's context.
 */
export const IRC_ROSTER_ENTRY = "subagent-irc-roster";

/** Data of an {@link IRC_ROSTER_ENTRY}. */
export interface IrcRosterRecord {
	/** {@link ircRosterBlockKey} of the rendered prompt block. */
	block: string;
	roster: IrcPeerRosterData;
}

function isIrcRosterRecord(data: unknown): data is IrcRosterRecord {
	if (!isRecord(data) || typeof data.block !== "string" || !isRecord(data.roster)) return false;
	const { peers, parkedCount, omittedCount } = data.roster;
	return (
		Array.isArray(peers) &&
		peers.every(isRecord) &&
		typeof parkedCount === "number" &&
		typeof omittedCount === "number"
	);
}

/** The roster record `entry` holds, when it is a well-formed {@link IRC_ROSTER_ENTRY}. */
export function ircRosterRecordOf(entry: SessionEntry): IrcRosterRecord | undefined {
	return entry.type === "custom" && entry.customType === IRC_ROSTER_ENTRY && isIrcRosterRecord(entry.data)
		? entry.data
		: undefined;
}

/** Key an {@link IRC_ROSTER_ENTRY} names its block by: the transcript keeps the block itself in `session_init`. */
export function ircRosterBlockKey(block: string): string {
	return Bun.hash(block).toString(36);
}

/** Blocks a state keeps: a roster of up to 32 peers is about 4.3 KB of JSON, a typical one under 1.1 KB. */
const KEPT_BLOCKS = 32;
/** Bytes of roster JSON a state keeps, a small part of a resume record's 256 KiB. */
const KEPT_ROSTER_BYTES = 16 * 1024;
/**
 * Bits of the dropped-key filter (2 KiB). The filter never forgets, and a subagent session that runs long with changing
 * peers drops a key for almost every roster it renders: such sessions had dropped about 465 keys. At 1,000 dropped keys
 * this size reads about 0.06% of the keys never dropped as maybe dropped, each such read a full read of the
 * transcript; at 2,000 about 2%. The record keeps it beside the other states within its 256 KiB.
 */
const FILTER_BITS = 16_384;
/** Bits each dropped key sets: seven positions suit this size from a few hundred to about 2,000 dropped keys. */
const FILTER_POSITIONS = 7;

/**
 * The bits `key` sets in the dropped-key filter: the first seven big-endian 32-bit words of the SHA-256 of its UTF-8
 * bytes, each modulo the filter's size. Each position takes its own part of the digest, so two keys share all seven
 * only by chance in each.
 */
function filterPositions(key: string): number[] {
	const digest = createHash("sha256").update(key, "utf8").digest();
	return Array.from({ length: FILTER_POSITIONS }, (_, word) => digest.readUInt32BE(word * 4) % FILTER_BITS);
}

/** Whether `filter` may hold `key`: true for every key added to it and for a few others. */
function mayHaveDropped(filter: string, key: string): boolean {
	if (filter === "") return false;
	const bytes = Buffer.from(filter, "base64");
	return filterPositions(key).every(bit => ((bytes[bit >> 3] ?? 0) & (1 << (bit & 7))) !== 0);
}

/** `filter` with `keys` added; the same text when there are none. */
function withDropped(filter: string, keys: readonly string[]): string {
	if (keys.length === 0) return filter;
	const bytes = filter === "" ? new Uint8Array(FILTER_BITS / 8) : new Uint8Array(Buffer.from(filter, "base64"));
	for (const key of keys) {
		for (const bit of filterPositions(key)) bytes[bit >> 3] = (bytes[bit >> 3] ?? 0) | (1 << (bit & 7));
	}
	return Buffer.from(bytes).toString("base64");
}

/** State of {@link ircRostersReducer}. */
export interface IrcRostersState {
	/**
	 * Each kept block's key, newest roster and the bytes of its largest roster's JSON recorded since it last entered the
	 * kept blocks, the block whose newest record is oldest first.
	 */
	records: [string, IrcPeerRosterData, number][];
	/** The keys of the blocks that left the kept blocks, as a filter (`""` while none left). */
	filter: string;
	/**
	 * In memory only, in a fold from `init()`: the newest roster of each block that left the kept blocks and was not
	 * recorded again, so a read past the bound answers from it as a fold that keeps every block. A bound leaves it out.
	 */
	displaced?: Map<string, IrcPeerRosterData>;
}

/**
 * Which blocks a transcript records, as a warm revive reads it: whether the transcript holds the record of a key, or
 * undefined where the resume record's bound may have dropped it. Keys a build records later are added.
 */
export class RecordedIrcBlocks {
	readonly #kept: Set<string>;
	readonly #filter: string;
	/** Keys whose record waits for a read of the whole transcript ({@link recordIrcRoster}). */
	readonly #checking = new Set<string>();

	constructor(kept: Iterable<string> = [], filter = "") {
		this.#kept = new Set(kept);
		this.#filter = filter;
	}

	has(key: string): boolean | undefined {
		if (this.#kept.has(key)) return true;
		return mayHaveDropped(this.#filter, key) ? undefined : false;
	}

	add(key: string): void {
		this.#kept.add(key);
	}

	/** Whether a record of `key` waits for a read of the whole transcript. */
	checking(key: string): boolean {
		return this.#checking.has(key);
	}

	/** Mark `key`'s record as waiting for a read of the whole transcript, or (`false`) as no longer waiting. */
	setChecking(key: string, checking: boolean): void {
		if (checking) this.#checking.add(key);
		else this.#checking.delete(key);
	}
}

/** What {@link ircRostersReducer} answers. */
export interface IrcRosters {
	/** The newest roster of each asked block key that the transcript records. */
	rosters: Map<string, IrcPeerRosterData>;
	recorded: RecordedIrcBlocks;
}

/**
 * The roster records of the transcript, file-wide: the newest roster of each block, the blocks ordered by their newest
 * record. Each step keeps the {@link KEPT_BLOCKS} blocks recorded most recently within {@link KEPT_ROSTER_BYTES} bytes,
 * each block counted at its largest roster since it last entered them; a block pushed out leaves at that step and its
 * key enters the filter. Which blocks leave depends on the records alone, so a fold on from a bound and a fold from
 * every entry keep the same blocks and the same filter. A block recorded after it left starts afresh with that record,
 * the newest roster in both folds. A fold from `init()` answers every key ({@link IrcRostersState.displaced}); on from
 * a bound, a read of a key the filter may hold and no kept block has throws past the bound.
 */
export const ircRostersReducer: SessionReducer<IrcRostersState, IrcRosters, readonly string[]> = {
	id: "core.subagent-irc-rosters",
	version: 3,
	scope: "file",
	retains:
		`the newest roster record of the ${KEPT_BLOCKS} blocks recorded most recently, within ${KEPT_ROSTER_BYTES} bytes ` +
		"of roster JSON counting each block at its largest roster since it last entered them, a block pushed out leaving " +
		`at that record; and a SHA-256 Bloom filter of ${FILTER_BITS} bits and ${FILTER_POSITIONS} positions per key, ` +
		"each its own 32-bit word of the digest modulo the size, of the block keys that left",
	init: () => ({ records: [], filter: "", displaced: new Map() }),
	step(state, entry) {
		const record = ircRosterRecordOf(entry);
		if (!record) return;
		const at = state.records.findIndex(([key]) => key === record.block);
		const size = Buffer.byteLength(JSON.stringify(record.roster));
		let largest = size;
		if (at >= 0) largest = Math.max(size, state.records.splice(at, 1)[0]![2]);
		else state.displaced?.delete(record.block);
		state.records.push([record.block, record.roster, largest]);
		let kept = 0;
		let bytes = 0;
		for (let index = state.records.length - 1; index >= 0 && kept < KEPT_BLOCKS; index--) {
			const blockBytes = state.records[index]![2];
			if (bytes + blockBytes > KEPT_ROSTER_BYTES) break;
			bytes += blockBytes;
			kept++;
		}
		const cut = state.records.length - kept;
		if (cut === 0) return;
		const left = state.records.splice(0, cut);
		for (const [key, roster] of left) state.displaced?.set(key, roster);
		state.filter = withDropped(
			state.filter,
			left.map(([key]) => key),
		);
	},
	bound: state => ({ records: state.records, filter: state.filter }),
	read(state, _now, keys) {
		const kept = new Map(state.records.map(([key, roster]) => [key, roster]));
		const { displaced } = state;
		const rosters = new Map<string, IrcPeerRosterData>();
		for (const key of keys) {
			const roster = kept.get(key) ?? displaced?.get(key);
			if (roster) rosters.set(key, roster);
			else if (!displaced && mayHaveDropped(state.filter, key)) {
				throw pastReducerBound(ircRostersReducer, `the roster of block ${key}, which the bound may have dropped`);
			}
		}
		const recorded = displaced
			? new RecordedIrcBlocks([...kept.keys(), ...displaced.keys()])
			: new RecordedIrcBlocks(kept.keys(), state.filter);
		return { rosters, recorded };
	},
	validate: (state): state is IrcRostersState =>
		isRecord(state) &&
		Array.isArray(state.records) &&
		state.records.every(
			record =>
				Array.isArray(record) &&
				record.length === 3 &&
				typeof record[0] === "string" &&
				isRecord(record[1]) &&
				Number.isSafeInteger(record[2]),
		) &&
		typeof state.filter === "string" &&
		(state.filter === "" || Buffer.from(state.filter, "base64").byteLength === FILTER_BITS / 8),
};

/**
 * The roster records of the blocks `keys` names, as a warm revive reads them: from the resume record's state and the
 * entries read from its cut on, and in full only where the bound may have dropped one of them.
 */
export function readIrcRosters(sessionManager: SessionManager, keys: readonly string[]): Promise<IrcRosters> {
	return sessionManager.withHistory(() => sessionManager.readReducer(ircRostersReducer, keys));
}

/**
 * Records `roster` as the roster of the block `key` names unless the transcript holds it already, by `recorded`.
 * Where the bound may have dropped the key, the write waits for a read of the whole transcript and happens only when
 * no record of the key is found, and only while the manager still holds the session it held before the read; the
 * returned promise settles then. A failed read is logged and writes nothing, and a later render of the block reads again.
 */
export function recordIrcRoster(
	sessionManager: SessionManager,
	recorded: RecordedIrcBlocks,
	key: string,
	roster: IrcPeerRosterData,
): Promise<void> | undefined {
	const known = recorded.has(key);
	if (known || recorded.checking(key)) return undefined;
	const record: IrcRosterRecord = { block: key, roster };
	if (known === false) {
		recorded.add(key);
		sessionManager.appendCustomEntry(IRC_ROSTER_ENTRY, record);
		return undefined;
	}
	recorded.setChecking(key, true);
	const sessionId = sessionManager.getSessionId();
	const sessionFile = sessionManager.getSessionFile();
	return readIrcRosters(sessionManager, [key]).then(
		full => {
			recorded.setChecking(key, false);
			// A switch while the transcript loaded: the answer, and a write, would be another session's.
			if (sessionManager.getSessionId() !== sessionId || sessionManager.getSessionFile() !== sessionFile) return;
			recorded.add(key);
			if (!full.recorded.has(key)) sessionManager.appendCustomEntry(IRC_ROSTER_ENTRY, record);
		},
		(error: unknown) => {
			recorded.setChecking(key, false);
			logger.warn("Could not read a subagent's roster records before recording one", {
				key,
				error: error instanceof Error ? error.message : String(error),
			});
		},
	);
}
