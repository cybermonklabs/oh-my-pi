/**
 * The roster records a warm revive reads (`ircRostersReducer`): a state keeps the 32 blocks recorded most recently, a
 * block pushed out leaving at the record that pushes it, and a filter of the keys that left, so a revive of a session
 * read from its newest compaction on answers as a full read without reading the history, except for a block that left.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeEncodedJson, encodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	IRC_ROSTER_ENTRY,
	type IrcRosters,
	ircRosterRecordOf,
	type IrcRostersState,
	ircRostersReducer,
	readIrcRosters,
	RecordedIrcBlocks,
	recordIrcRoster,
} from "@oh-my-pi/pi-coding-agent/task/irc-roster-records";
import type { IrcPeerRosterData } from "@oh-my-pi/pi-coding-agent/task/subagent-session-options";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, KiB, MiB, openFullReference, user } from "../session/resume-tail-fixture";

/** The roster of block `n`: one peer of its own, about 110 bytes of JSON. */
function roster(n: number): IrcPeerRosterData {
	return {
		peers: [{ id: `Peer${n}`, displayName: `Peer${n}`, kind: "sub", status: "idle" }],
		parkedCount: 0,
		omittedCount: 0,
	};
}

/** The key of block `n`. */
const key = (n: number) => `block${n}`;

/** Block `n`'s roster with `bytes` bytes of activity text. */
function sized(n: number, bytes: number): IrcPeerRosterData {
	return { ...roster(n), peers: [{ ...roster(n).peers[0]!, activity: "x".repeat(bytes) }] };
}

/** A record of block `n` with its roster, or of a block key with a roster. */
type RosterItem = number | [string, IrcPeerRosterData];

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index);

/** `busy` recorded between each of 100 blocks that push older blocks out, each time with another roster. */
const busyBetween = (): RosterItem[] => range(0, 100).flatMap((n): RosterItem[] => [["busy", roster(1000 + n)], n]);

/**
 * A session of about 1.25 MiB whose roster records of `items` (blocks 0 to 39 unless given) lie before its newest
 * compaction's cut: the records, request and reply pairs of about 3.9 KB each, then a compaction that keeps the last
 * 100 KB. Of blocks 0 to 39 its resume record keeps blocks 8 to 39 and drops 0 to 7.
 */
async function sessionPastTheCaps(
	dir: string,
	items: readonly RosterItem[] = range(0, 40),
): Promise<{ file: string; bytes: Uint8Array }> {
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-opus-5-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	for (const item of items) {
		const [block, data] = typeof item === "number" ? [key(item), roster(item)] : item;
		manager.appendCustomEntry(IRC_ROSTER_ENTRY, { block, roster: data });
	}
	const stat = new FileSessionStorage();
	const size = () => stat.statSync(file).size;
	const offsets: { id: string; at: number }[] = [];
	for (let n = 0; size() < 1.25 * MiB; n++) {
		const at = size();
		const text = `pad${n} `.repeat(500);
		offsets.push({ id: manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")), at });
	}
	const kept = offsets.findLast(entry => entry.at <= size() - 100 * KiB) ?? offsets[0]!;
	manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
	await manager.close();
	return { file, bytes: await Bun.file(file).bytes() };
}

/** The block keys of a session's roster records, in file order. */
async function recordedKeys(manager: SessionManager): Promise<string[]> {
	await manager.loadHistory();
	return manager.getEntries().flatMap(entry => ircRosterRecordOf(entry)?.block ?? []);
}

const opened: SessionManager[] = [];
afterEach(async () => {
	for (const manager of opened.splice(0)) await manager.close();
});

async function openBoth(
	dir: string,
	items?: readonly RosterItem[],
): Promise<{ partial: SessionManager; full: SessionManager }> {
	const { file, bytes } = await sessionPastTheCaps(dir, items);
	const partial = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	const full = await openFullReference(file, dir, bytes);
	opened.push(partial, full);
	expect(partial.isHistoryLoaded()).toBe(false);
	return { partial, full };
}

describe("roster records of a session read from its newest compaction on, past the record's caps", () => {
	it("answers a revive's read of kept and unrecorded blocks as a full read, staying partial", async () => {
		using dir = TempDir.createSync("@omp-irc-rosters-revive-");
		const { partial, full } = await openBoth(dir.path());
		const asked = [key(39), key(8), "never-recorded"];
		const fallbacks = { ...SessionManager.historyFallbacks };
		const fromRecord = await readIrcRosters(partial, asked);
		const fromFull = await readIrcRosters(full, asked);
		expect([...fromRecord.rosters]).toEqual([...fromFull.rosters]);
		expect([...fromRecord.rosters.keys()]).toEqual([key(39), key(8)]);
		expect(partial.isHistoryLoaded()).toBe(false);
		expect(SessionManager.historyFallbacks).toEqual(fallbacks);
	}, 60_000);

	it("answers a block recorded between each of 96 blocks that push others out from the record, staying partial", async () => {
		using dir = TempDir.createSync("@omp-irc-rosters-busy-");
		// Through block 95: a window ordered by first record pushes `busy` out at blocks 31, 63 and 95.
		const { partial, full } = await openBoth(dir.path(), busyBetween().slice(0, 192));
		const fromRecord = await readIrcRosters(partial, ["busy"]);
		expect(fromRecord.rosters.get("busy")).toEqual(roster(1095));
		expect([...fromRecord.rosters]).toEqual([...(await readIrcRosters(full, ["busy"])).rosters]);
		expect(partial.isHistoryLoaded()).toBe(false);
	}, 60_000);

	it("throws past the bound for a dropped block, and the revive's read then answers it in full, counted", async () => {
		using dir = TempDir.createSync("@omp-irc-rosters-dropped-");
		const { partial, full } = await openBoth(dir.path());
		let thrown: unknown;
		try {
			partial.readReducer(ircRostersReducer, [key(0)]);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SessionHistoryNotLoadedError);
		expect((thrown as SessionHistoryNotLoadedError).pastBound).toBe(true);
		const reason = (thrown as Error).message;
		const before = SessionManager.historyFallbacks[reason] ?? 0;
		const answer = await readIrcRosters(partial, [key(0)]);
		expect(answer.rosters.get(key(0))).toEqual((await readIrcRosters(full, [key(0)])).rosters.get(key(0)));
		expect(partial.isHistoryLoaded()).toBe(true);
		expect(SessionManager.historyFallbacks[reason]).toBe(before + 1);
	}, 60_000);

	it("records a dropped block rendered again only after reading the history, as a full-read run records", async () => {
		using dir = TempDir.createSync("@omp-irc-rosters-record-");
		const { partial, full } = await openBoth(dir.path());
		const runs: string[][] = [];
		for (const manager of [partial, full]) {
			const { recorded } = await readIrcRosters(manager, []);
			const dropped = recordIrcRoster(manager, recorded, key(0), roster(0));
			if (manager === partial) {
				expect(dropped).toBeDefined();
				expect(manager.isHistoryLoaded()).toBe(false);
			}
			await dropped;
			expect(recordIrcRoster(manager, recorded, "new-block", roster(99))).toBeUndefined();
			runs.push(await recordedKeys(manager));
		}
		expect(runs[0]).toEqual(runs[1]!);
		expect(runs[0]!.filter(block => block === key(0))).toEqual([key(0)]);
		expect(runs[0]!.at(-1)).toBe("new-block");
	}, 60_000);
});

describe("a roster state folded on from the record's bound", () => {
	/** Roster record entries of `items`, in order, the first numbered `from`. */
	function entries(items: readonly RosterItem[], from: number): SessionEntry[] {
		return items.map((item, index) => ({
			type: "custom",
			customType: IRC_ROSTER_ENTRY,
			id: `e${from + index}`,
			parentId: index === 0 && from === 0 ? null : `e${from + index - 1}`,
			timestamp: new Date(Date.UTC(2026, 10, 1, 0, 0, from + index)).toISOString(),
			data:
				typeof item === "number" ? { block: key(item), roster: roster(item) } : { block: item[0], roster: item[1] },
		})) as SessionEntry[];
	}

	function fold(state: IrcRostersState, list: readonly SessionEntry[]): IrcRostersState {
		for (const entry of list) ircRostersReducer.step(state, entry, { onPath: true });
		return state;
	}

	/** The newest roster of each block `list` records. */
	function newest(list: readonly SessionEntry[]): Map<string, IrcPeerRosterData> {
		const rosters = new Map<string, IrcPeerRosterData>();
		for (const entry of list) {
			const record = ircRosterRecordOf(entry);
			if (record) rosters.set(record.block, record.roster);
		}
		return rosters;
	}

	/**
	 * Records built at each of `cuts` (entry counts, rising) as compactions build them, each on the previous record:
	 * bounded, encoded, decoded and folded on. `mismatches` names each whose bytes differ from the bound of a fold from
	 * every entry before its cut, and `refusals` each that `exact` refused. At each, every key of `keys` is read alone
	 * from the state folded on from the previous record (`onward`), from the new record (`record`) and from the fold
	 * from every entry (`full`): `wrong` names each read that answers otherwise than the newest roster before the cut,
	 * and each read of `full` that throws; `fenced` each other read that throws past the bound.
	 */
	function chain(list: readonly SessionEntry[], cuts: readonly number[], keys: readonly string[]) {
		const mismatches: number[] = [];
		const refusals: number[] = [];
		const wrong: string[] = [];
		const fenced: string[] = [];
		let record: string | undefined;
		let from = 0;
		for (const cut of cuts) {
			const stored = record === undefined ? ircRostersReducer.init() : decodeEncodedJson(record);
			if (!ircRostersReducer.validate(stored)) throw new Error(`the record before entry ${from} is not valid`);
			let onward = fold(stored, list.slice(from, cut));
			if (record !== undefined && ircRostersReducer.exact?.(onward) === false) {
				refusals.push(cut);
				onward = fold(ircRostersReducer.init(), list.slice(0, cut));
			}
			const full = fold(ircRostersReducer.init(), list.slice(0, cut));
			const encoded = encodeReducerState(ircRostersReducer.bound!(onward, 0));
			if (encoded !== encodeReducerState(ircRostersReducer.bound!(full, 0))) mismatches.push(cut);
			const reference = newest(list.slice(0, cut));
			const states = { onward, record: decodeEncodedJson(encoded) as IrcRostersState, full };
			for (const block of keys) {
				for (const [name, state] of Object.entries(states)) {
					let answer: IrcRosters;
					try {
						answer = ircRostersReducer.read(state, 0, [block]);
					} catch (error) {
						if (!(error instanceof SessionHistoryNotLoadedError) || !error.pastBound) throw error;
						(name === "full" ? wrong : fenced).push(`${cut}/${name}/${block}`);
						continue;
					}
					const recorded = answer.recorded.has(block);
					const recordedRight =
						name === "full" ? recorded === reference.has(block) : recorded !== !reference.has(block);
					if (!recordedRight || !Bun.deepEquals(answer.rosters.get(block), reference.get(block))) {
						wrong.push(`${cut}/${name}/${block}`);
					}
				}
			}
			record = encoded;
			from = cut;
		}
		return { mismatches, refusals, wrong, fenced };
	}

	/** A uniform draw in [0, 1) from `seed` on (mulberry32). */
	function draws(seed: number): () => number {
		let state = seed;
		return () => {
			state = (state + 0x6d2b79f5) | 0;
			let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
			mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
			return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
		};
	}

	it("keeps a block recorded between each of 100 blocks that push others out, and reads it from every record", () => {
		const list = entries(busyBetween(), 0);
		const state = ircRostersReducer.init();
		const left: number[] = [];
		for (const [index, entry] of list.entries()) {
			ircRostersReducer.step(state, entry, { onPath: true });
			if (!state.records.some(([block]) => block === "busy")) left.push(index);
		}
		expect(left).toEqual([]);
		expect(state.displaced?.size).toBe(100 - 31);
		const cuts = range(1, 41).map(n => n * 5);
		expect(chain(list, cuts, ["busy"])).toEqual({ mismatches: [], refusals: [], wrong: [], fenced: [] });
	});

	it("builds every record of a chain across blocks that leave and come back as a fold from every entry does", () => {
		const draw = draws(7923);
		const items: RosterItem[] = range(0, 1500).map(index => {
			const n = Math.floor(draw() ** 2 * 120);
			const bytes = draw() < 0.08 ? 2000 + Math.floor(draw() * 4000) : Math.floor(draw() * 300);
			return [key(n), { ...sized(n, bytes), parkedCount: index }];
		});
		const list = entries(items, 0);
		const cuts: number[] = [];
		for (let cut = 0; cut < list.length;) {
			cut = Math.min(list.length, cut + 1 + Math.floor(draw() * 25));
			cuts.push(cut);
		}
		const { mismatches, refusals, wrong, fenced } = chain(list, cuts, [...range(0, 120).map(key), "never-recorded"]);
		expect({ mismatches, refusals, wrong }).toEqual({ mismatches: [], refusals: [], wrong: [] });
		expect(fenced.length).toBeGreaterThan(0);
		// Blocks recorded again after they left: the chain crosses many returns.
		const state = ircRostersReducer.init();
		let returns = 0;
		for (const entry of list) {
			if (state.displaced?.has(ircRosterRecordOf(entry)!.block)) returns++;
			ircRostersReducer.step(state, entry, { onPath: true });
		}
		expect(returns).toBeGreaterThan(100);
	});

	it("equals the bound of a fold from every entry, encoded bytes included, when it drops blocks again", () => {
		const first = range(0, 40);
		const later = [20, ...range(40, 45)];
		const all = [...entries(first, 0), ...entries(later, first.length)];
		const built = ircRostersReducer.bound!(fold(ircRostersReducer.init(), all), 0);
		const record = ircRostersReducer.bound!(fold(ircRostersReducer.init(), all.slice(0, first.length)), 0);
		const onward = fold(JSON.parse(JSON.stringify(record)), all.slice(first.length));
		expect(encodeReducerState(ircRostersReducer.bound!(onward, 0))).toBe(encodeReducerState(built));
		// Block 20 was recorded again before blocks 40 to 44, so it is newer than 39 and older than 40.
		expect(built.records.map(([block]) => block)).toEqual(
			[...range(13, 20), ...range(21, 40), 20, ...range(40, 45)].map(key),
		);
	});

	it("starts a block that left afresh when it is recorded again, counting its size from that record", () => {
		// Block 0 first with a roster of about 6 KB, then back with one of about 110 bytes.
		const first = entries([[key(0), sized(0, 6000)], ...range(1, 40)], 0);
		const later = entries([0], first.length);
		const record = ircRostersReducer.bound!(fold(ircRostersReducer.init(), first), 0);
		expect(record.records.some(([block]) => block === key(0))).toBe(false);
		const onward = fold(JSON.parse(JSON.stringify(record)), later);
		const built = ircRostersReducer.bound!(fold(ircRostersReducer.init(), [...first, ...later]), 0);
		expect(encodeReducerState(ircRostersReducer.bound!(onward, 0))).toBe(encodeReducerState(built));
		expect(built.records.at(-1)).toEqual([key(0), roster(0), Buffer.byteLength(JSON.stringify(roster(0)))]);
		expect(ircRostersReducer.read(onward, 0, [key(0)]).rosters.get(key(0))).toEqual(roster(0));
	});

	it("reads fresh keys as maybe dropped at the rate of a 16,384-bit filter of 7 positions holding 1,000 keys", () => {
		const bits = 16_384;
		const positions = 7;
		const dropped = 1000;
		const fresh = 100_000;
		const { filter } = ircRostersReducer.bound!(
			fold(ircRostersReducer.init(), entries(range(0, dropped + 32), 0)),
			0,
		);
		const recorded = new RecordedIrcBlocks([], filter);
		let falseHits = 0;
		for (let n = 0; n < fresh; n++) if (recorded.has(`fresh-block-${n}`) === undefined) falseHits++;
		// About 61 expected: a filter that answers too often, or never, is out of these bounds.
		const fill = 1 - Math.exp((-positions * dropped) / bits);
		const expected = fresh * fill ** positions;
		expect(falseHits).toBeLessThanOrEqual(3 * expected);
		expect(falseHits).toBeGreaterThanOrEqual(expected / 3);
		expect(range(0, dropped).every(n => recorded.has(key(n)) === undefined)).toBe(true);
		const bytes = Buffer.from(filter, "base64");
		expect(bytes.byteLength).toBe(bits / 8);
		let set = 0;
		for (const byte of bytes) for (let bit = 0; bit < 8; bit++) if (byte & (1 << bit)) set++;
		// Within about three standard deviations of the expected count of set bits (about 5,700).
		expect(Math.abs(set - bits * fill)).toBeLessThan(200);
	});

	it("equals the bound of a fold from every entry when a kept block is recorded again with a smaller roster", () => {
		// Rosters of about 7 KB and 10 KB: the 16 KiB of the record hold only the newer one.
		const first = entries(
			[
				["old", sized(1, 7000)],
				["kept", sized(2, 10_000)],
			],
			0,
		);
		const later = entries([["kept", roster(2)]], first.length);
		const record = ircRostersReducer.bound!(fold(ircRostersReducer.init(), first), 0);
		expect(record.records.map(([block]) => block)).toEqual(["kept"]);
		const onward = fold(JSON.parse(JSON.stringify(record)), later);
		const built = ircRostersReducer.bound!(fold(ircRostersReducer.init(), [...first, ...later]), 0);
		expect(encodeReducerState(ircRostersReducer.bound!(onward, 0))).toBe(encodeReducerState(built));
		expect(built.records.map(([block]) => block)).toEqual(["kept"]);
	});
});

describe("recording a block the record's filter may hold", () => {
	/** A filter holding blocks 0 and 1: a bound that kept blocks 2 to 33. */
	function filterOfBlocksZeroAndOne(): string {
		const state = ircRostersReducer.init();
		for (let n = 0; n < 34; n++) {
			ircRostersReducer.step(
				state,
				{
					type: "custom",
					customType: IRC_ROSTER_ENTRY,
					id: `e${n}`,
					parentId: n === 0 ? null : `e${n - 1}`,
					timestamp: new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString(),
					data: { block: key(n), roster: roster(n) },
				} as SessionEntry,
				{ onPath: true },
			);
		}
		return ircRostersReducer.bound!(state, 0).filter;
	}

	async function sessionWithoutRosters(dir: string): Promise<SessionManager> {
		const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		manager.appendMessage(user("a session with no roster record"));
		await manager.ensureOnDisk();
		opened.push(manager);
		return manager;
	}

	it("writes the record once when a render after a failed read reads again", async () => {
		using dir = TempDir.createSync("@omp-irc-rosters-retry-");
		const manager = await sessionWithoutRosters(dir.path());
		const recorded = new RecordedIrcBlocks([], filterOfBlocksZeroAndOne());
		expect(recorded.has(key(0))).toBeUndefined();
		vi.spyOn(manager, "withHistory").mockRejectedValueOnce(new Error("the read failed"));
		await recordIrcRoster(manager, recorded, key(0), roster(0));
		await recordIrcRoster(manager, recorded, key(0), roster(0));
		expect(recordIrcRoster(manager, recorded, key(0), roster(0))).toBeUndefined();
		expect(await recordedKeys(manager)).toEqual([key(0)]);
	}, 30_000);

	it("writes nothing to the session a switch moved the manager to while the transcript loaded", async () => {
		using dir = TempDir.createSync("@omp-irc-rosters-switch-");
		const other = await sessionWithoutRosters(dir.path());
		const otherFile = other.getSessionFile()!;
		await other.close();
		opened.splice(opened.indexOf(other), 1);
		const manager = await sessionWithoutRosters(dir.path());
		const recorded = new RecordedIrcBlocks([], filterOfBlocksZeroAndOne());
		const withHistory = manager.withHistory.bind(manager);
		vi.spyOn(manager, "withHistory").mockImplementationOnce(async read => {
			await manager.setSessionFile(otherFile);
			return withHistory(read);
		});
		await recordIrcRoster(manager, recorded, key(0), roster(0));
		expect(manager.getSessionFile()).toBe(otherFile);
		expect(await recordedKeys(manager)).toEqual([]);
	}, 30_000);
});
