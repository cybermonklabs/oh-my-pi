/**
 * A compaction's resume record holds the id of every entry before its cut in one fixed-size Bloom filter
 * (`ResumeIdSet`): no id it holds reads as absent, however full it is; a record built on another holds the bits a build
 * from every entry holds; minting a new id ends after a bounded number of draws however many ids it reads as held; a
 * resume's `getEntry` fences are counted by what the caller gets once the older entries are read; and a record of the
 * earlier layout, a list of doubling filters, is refused.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	IdSetWriter,
	RESUME_ID_SET_STORED_MAX_BYTES,
	readResumeIdSet,
	readResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { RESUME_ID_SET_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { CompactionEntry, ResumeIdSet, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { generateId, SHORT_ID_DRAWS } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	generateSession,
	KiB,
	MiB,
	pathSince,
	recordsWithOffsets,
	rewriteCompaction,
	user,
} from "./resume-tail-fixture";

/** The `n`th of a run of distinct 8-hex-digit ids, as `generateId` mints them. */
function hexId(n: number): string {
	return n.toString(16).padStart(8, "0");
}

/**
 * An id set as a build before the union filter wrote it: filters of 1024, 2048, 4096, … ids, 10 bits an id each, of
 * which each id sets 7, at `(h1 + j * h2) mod m` with the MurmurHash3 of the id under seeds 0 and 1.
 */
function earlierLayoutIdSet(ids: readonly string[]) {
	const filters: { capacity: number; count: number; bits: string }[] = [];
	for (let start = 0, capacity = 1024; start < ids.length; start += capacity, capacity *= 2) {
		const bits = new Uint8Array((capacity * 10) / 8);
		const added = ids.slice(start, start + capacity);
		for (const id of added) {
			const h1 = Bun.hash.murmur32v3(id, 0);
			const h2 = Bun.hash.murmur32v3(id, 1);
			for (let j = 0; j < 7; j++) {
				const bit = (h1 + j * h2) % (bits.length * 8);
				bits[bit >> 3] = bits[bit >> 3]! | (1 << (bit & 7));
			}
		}
		filters.push({ capacity, count: added.length, bits: Buffer.from(bits).toString("base64") });
	}
	return { hashes: 7, bitsPerId: 10, filters };
}

describe("a resume record's id set", () => {
	it("reads every id it holds as held near saturation, 600,000 ids, where nearly every other id reads as held too", () => {
		const ids = Array.from({ length: 600_000 }, (_, n) => hexId(n));
		const writer = new IdSetWriter();
		for (const id of ids) writer.add(id);
		const stored = JSON.parse(JSON.stringify(writer.finish())) as ResumeIdSet;
		expect(stored.count).toBe(600_000);
		const holds = readResumeIdSet(stored);
		expect(ids.filter(id => !holds(id))).toEqual([]);
		let others = 0;
		for (let n = 0; n < 10_000; n++) if (holds(hexId(0x8000_0000 + n))) others++;
		console.log(`600,000 ids: ${others} of 10,000 other ids read as held`);
		expect(others / 10_000).toBeGreaterThan(0.95);
	});

	it("holds the same count and bits built on an earlier set's stored text as built from every id", () => {
		const ids = Array.from({ length: 200_000 }, () => crypto.randomUUID().slice(-8));
		const whole = new IdSetWriter();
		for (const id of ids) whole.add(id);
		const earlier = new IdSetWriter();
		for (const id of ids.slice(0, 70_000)) earlier.add(id);
		const later = new IdSetWriter(JSON.parse(JSON.stringify(earlier.finish())) as ResumeIdSet);
		for (const id of ids.slice(70_000)) later.add(id);
		expect(later.finish()).toEqual(whole.finish());
	});

	it("takes at most RESUME_ID_SET_STORED_MAX_BYTES of a record however many ids it holds", () => {
		const writer = new IdSetWriter();
		const bytes: Record<number, number> = {};
		let added = 0;
		for (const count of [0, 1_000, 10_000, 100_000, 1_000_000]) {
			while (added < count) writer.add(hexId(added++));
			bytes[count] = Buffer.byteLength(JSON.stringify(writer.finish()), "utf8");
		}
		console.log(`ID_SET_BYTES ${JSON.stringify(bytes)} of at most ${RESUME_ID_SET_STORED_MAX_BYTES}`);
		for (const stored of Object.values(bytes)) expect(stored).toBeLessThanOrEqual(RESUME_ID_SET_STORED_MAX_BYTES);
	});
});

describe("minting a new entry id", () => {
	it("ends after SHORT_ID_DRAWS draws that all collide, with a 16-digit id that no 8-digit id equals", () => {
		let draws = 0;
		const everyId = {
			has: () => {
				draws++;
				return true;
			},
		};
		const minted = [generateId(everyId), generateId(everyId)];
		expect(draws).toBe(2 * SHORT_ID_DRAWS);
		for (const id of minted) expect(id).toMatch(/^[0-9a-f]{16}$/);
		expect(minted[0]).not.toBe(minted[1]);
	});
});

describe("a resume from a compaction's cut", () => {
	let root: TempDir;
	let fixture: { bytes: Uint8Array; compactionId: string; cut: string };

	beforeAll(async () => {
		root = TempDir.createSync("@omp-resume-id-set-");
		const generated = await generateSession(path.join(root.path(), "generated"), 1.5 * MiB, {
			lastBefore: 300 * KiB,
		});
		fixture = {
			bytes: await Bun.file(generated.file).bytes(),
			compactionId: generated.compactions.at(-1)!,
			cut: generated.cut,
		};
	}, 60_000);

	afterAll(() => root?.removeSync());

	/** A copy of the generated session at a new file, with `change` applied to its newest compaction. */
	async function copyOf(name: string, change?: (compaction: CompactionEntry) => void): Promise<string> {
		const file = path.join(root.path(), `${name}.jsonl`);
		await Bun.write(file, fixture.bytes);
		if (change) await rewriteCompaction(file, fixture.compactionId, change);
		return file;
	}

	/** The manager of `file` opened from file storage, and which way the open went. */
	async function open(file: string): Promise<{ manager: SessionManager; opened: string }> {
		const before = { ...SessionManager.transcriptLoads };
		const manager = await SessionManager.open(file, root.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		return { manager, opened: pathSince(before) };
	}

	/** The entries of `file` in file order, and its newest compaction as stored. */
	async function stored(file: string): Promise<{ entries: SessionEntry[]; compaction: CompactionEntry }> {
		const entries = (await recordsWithOffsets(file)).slice(1).map(record => record.entry as SessionEntry);
		const compaction = entries.find(entry => entry.id === fixture.compactionId) as CompactionEntry;
		return { entries, compaction };
	}

	it("mints ids the older entries do not have where its record's id set reads every id as held", async () => {
		const saturated = Bun.zstdCompressSync(new Uint8Array(RESUME_ID_SET_BYTES).fill(0xff)).toString("base64");
		const file = await copyOf("saturated", compaction => {
			compaction.resume!.ids = { count: compaction.resume!.ids!.count, bits: saturated };
		});
		const { manager, opened } = await open(file);
		try {
			expect(opened).toBe("partial");
			const minted = [1, 2, 3].map(n => manager.appendMessage(user(`after the cut ${n}`)));
			for (const id of minted) expect(id).toMatch(/^[0-9a-f]{16}$/);
			await manager.loadHistory();
			const ids = manager.getEntries().map(entry => entry.id);
			expect(new Set(ids).size).toBe(ids.length);
			for (const id of minted) expect(manager.getEntry(id)?.id).toBe(id);
		} finally {
			await manager.close();
		}
	});

	it("counts getEntry's fences once the older entries load: older entries, and an id only the id set may hold", async () => {
		const file = await copyOf("fences");
		const { entries, compaction } = await stored(file);
		const older = [entries[1]!.id, entries[2]!.id];
		expect(entries.findIndex(entry => entry.id === fixture.cut)).toBeGreaterThan(2);
		const mayHold = readResumeIdSet(compaction.resume!.ids!);
		const held = new Set(entries.map(entry => entry.id));
		let absent = "";
		for (let n = 0; !absent && n < 10_000_000; n++) {
			const probe = `probe-${n}`;
			if (mayHold(probe) && !held.has(probe)) absent = probe;
		}
		expect(absent).not.toBe("");

		const { manager, opened } = await open(file);
		try {
			expect(opened).toBe("partial");
			const before = { ...SessionManager.entryFences };
			const hits = SessionManager.historyFenceHits.total;
			for (const id of [...older, absent]) {
				expect(() => manager.getEntry(id)).toThrow(SessionHistoryNotLoadedError);
			}
			expect(SessionManager.historyFenceHits.total - hits).toBe(3);
			expect(SessionManager.entryFences).toEqual(before);
			await manager.loadHistory();
			for (const id of older) expect(manager.getEntry(id)?.id).toBe(id);
			expect(manager.getEntry(absent)).toBeUndefined();
			expect({
				older: SessionManager.entryFences.older - before.older,
				absent: SessionManager.entryFences.absent - before.absent,
			}).toEqual({ older: 2, absent: 1 });
		} finally {
			await manager.close();
		}
	});

	it("refuses a record of the earlier layout: the session reads in full once, and its next record holds every id", async () => {
		const own = await copyOf("own");
		const ownRecord = await stored(own);
		const sessionId = ownRecord.compaction.resume!.sessionId;
		expect(readResumeRecord(ownRecord.compaction, sessionId)).toBeDefined();
		const { manager: control, opened: ownPath } = await open(own);
		await control.close();
		expect(ownPath).toBe("partial");

		const cut = ownRecord.entries.findIndex(entry => entry.id === fixture.cut);
		const ids = ownRecord.entries.slice(0, cut).map(entry => entry.id);
		const file = await copyOf("earlier-layout", compaction => {
			expect(compaction.resume!.entryCount).toBe(ids.length);
			Object.assign(compaction.resume!, { ids: earlierLayoutIdSet(ids) });
		});
		expect(readResumeRecord((await stored(file)).compaction, sessionId)).toBeUndefined();
		const { manager, opened } = await open(file);
		try {
			expect(opened).toBe("full");
			const kept = manager.appendMessage(user("kept after the refused record"));
			const compactionId = manager.appendCompaction("after the earlier layout", undefined, kept, 100);
			const record = readResumeRecord(manager.getEntry(compactionId) as CompactionEntry, sessionId)!;
			const everyEntry = new IdSetWriter();
			for (const entry of manager.getEntries().slice(0, record.entryCount)) everyEntry.add(entry.id);
			expect(record.ids).toEqual(everyEntry.finish());
		} finally {
			await manager.close();
		}
		const { manager: reopened, opened: again } = await open(file);
		await reopened.close();
		expect(again).toBe("partial");
	});
});
