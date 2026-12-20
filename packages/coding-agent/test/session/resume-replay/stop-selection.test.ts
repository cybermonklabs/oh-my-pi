import { expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ByteRange, ReplayStop } from "./contracts";
import { replayEligibility, type ReplayStopLines, selectReplayStops } from "./stop-selection";

function stop(k: number, eligible = true): ReplayStop {
	return {
		k,
		compactionId: `c${k}`,
		entryIndex: k * 10,
		end: 8 * 1024 * 1024,
		cut: { id: `cut${k}`, index: k * 10 - 5, start: 7 * 1024 * 1024, bytes: 100, digest: "0".repeat(64) },
		compaction: { id: `c${k}`, index: k * 10, start: 8 * 1024 * 1024 - 100, bytes: 100, digest: "0".repeat(64) },
		at: 0,
		resumeAt: 60_000,
		cooldownMovedFrom: null,
		eligible,
		exclusion: eligible ? null : "tail-window",
		walk: [],
		position: {
			position: {
				kind: "entry",
				id: "held",
				line: { id: "held", index: 0, start: 100, bytes: 100, digest: "0".repeat(64) },
			},
			rawPosition: { kind: "entry", id: "held" },
			markerId: "marker",
			pendingId: null,
			unfinishedId: null,
		},
		cards: 1,
		answersLine: null,
		comparison: false,
		selectionReasons: [],
		model: {} as Model,
		modelSource: {
			entryId: `reply${k}`,
			index: k * 10 - 1,
			selector: "synthetic/model",
			descriptorSha256: "0".repeat(64),
		},
		role: { role: "worker", issue: null, tree: null, project: "legion", controller: false },
		recordBytes: 100,
		idSetBytes: 10,
		cardTimesBytes: 0,
	};
}

function kept(end: number, start: number, bytes = 100): ReplayStopLines {
	return {
		end,
		cut: { start, bytes },
		firstKept: { start, bytes },
		replayThrough: null,
		compaction: { start: end - 1, bytes: 1 },
	};
}

test("R6 includes a walk stop exactly at the half-file terminal window boundary and refuses one before it", () => {
	const end = 4 * 1024 * 1024;
	const windows = [
		{ start: end - 512 * 1024, bytes: 512 * 1024 },
		{ start: end / 2, bytes: end / 2 },
	];
	expect(replayEligibility(kept(end, end / 2), [])).toEqual({
		eligible: true,
		exclusion: null,
		walk: windows,
		causes: [],
	});
	expect(replayEligibility(kept(end, end / 2 - 1), [])).toEqual({
		eligible: false,
		exclusion: "tail-window",
		walk: windows,
		causes: ["tail-window"],
	});
});

test("R6 stops at the first sufficient window and rejects sub-megabyte stops", () => {
	expect(replayEligibility(kept(2 * 1024 * 1024, 2 * 1024 * 1024 - 100, 50), []).walk).toEqual([
		{ start: 1536 * 1024, bytes: 512 * 1024 },
	]);
	expect(replayEligibility(kept(1024 * 1024 - 1, 900_000, 50), []).eligible).toBe(false);
});

test("the walk ends at the first window holding the line start of the entry the head's walk stops at", () => {
	const end = 4 * 1024 * 1024;
	const first = { start: end - 512 * 1024, bytes: 512 * 1024 };
	const second = { start: end / 2, bytes: end / 2 };
	expect(replayEligibility(kept(end, first.start), []).walk).toEqual([first]);
	// The head's read of the first window starts at this line's first byte but visits no line that starts there.
	expect(replayEligibility(kept(end, first.start - 1), []).walk).toEqual([first, second]);
	expect(
		replayEligibility({ ...kept(end, end - 400 * 1024), replayThrough: { start: end - 600 * 1024, bytes: 100 } }, [])
			.walk,
	).toEqual([first]);
});

test("a native compaction that names neither a first kept nor a replay-through entry ends the walk at its own line", () => {
	const end = 4 * 1024 * 1024;
	const windows = [
		{ start: end - 512 * 1024, bytes: 512 * 1024 },
		{ start: end / 2, bytes: end / 2 },
	];
	const whole = (compaction: ByteRange): ReplayStopLines => ({
		end,
		cut: compaction,
		firstKept: null,
		replayThrough: null,
		compaction,
	});
	expect(replayEligibility(whole({ start: end - 600 * 1024, bytes: 600 * 1024 }), [])).toEqual({
		eligible: true,
		exclusion: null,
		walk: windows,
		causes: [],
	});
	expect(replayEligibility(whole({ start: end / 2 - 1, bytes: end / 2 + 1 }), [])).toEqual({
		eligible: false,
		exclusion: "tail-window",
		walk: windows,
		causes: ["tail-window"],
	});
});

test("a native compaction without a first kept entry ends the walk at its replay-through entry's window, past its cut's", () => {
	const end = 4 * 1024 * 1024;
	const first = { start: end - 512 * 1024, bytes: 512 * 1024 };
	const second = { start: end / 2, bytes: end / 2 };
	const cut = { start: end - 400 * 1024, bytes: 100 };
	const native: ReplayStopLines = {
		end,
		cut,
		firstKept: null,
		replayThrough: { start: end - 600 * 1024, bytes: 100 },
		compaction: { start: end - 100, bytes: 100 },
	};
	expect(replayEligibility(native, [])).toEqual({
		eligible: true,
		exclusion: null,
		walk: [first, second],
		causes: [],
	});
	// A walk that ended at the cut's own line would stop at the first window.
	expect(replayEligibility({ ...native, firstKept: cut, replayThrough: null }, []).walk).toEqual([first]);
	const lateCut = { start: end / 2 + 1000, bytes: 100 };
	expect(
		replayEligibility({ ...native, cut: lateCut, replayThrough: { start: end / 2 - 1, bytes: 100 } }, []).exclusion,
	).toBe("tail-window");
	expect(replayEligibility({ ...native, cut: lateCut, firstKept: lateCut, replayThrough: null }, []).eligible).toBe(
		true,
	);
	expect(() => replayEligibility({ ...native, replayThrough: { start: end - 50, bytes: 100 } }, [])).toThrow(
		"Invalid replay stop geometry",
	);
});

test("a native compaction judges patch records from its cut, not from its replay-through entry", () => {
	const end = 4 * 1024 * 1024;
	const native: ReplayStopLines = {
		end,
		cut: { start: end - 400 * 1024, bytes: 100 },
		firstKept: null,
		replayThrough: { start: end - 600 * 1024, bytes: 100 },
		compaction: { start: end - 100, bytes: 100 },
	};
	const between = { start: end - 500 * 1024, bytes: 100 };
	expect(
		replayEligibility(native, [{ kind: "patch", record: between, targets: [{ start: 1, bytes: 100 }] }]).causes,
	).toEqual([]);
	expect(
		replayEligibility(native, [
			{ kind: "patch", record: { start: end - 300 * 1024, bytes: 100 }, targets: [between] },
		]).causes,
	).toEqual(["patch-before-cut"]);
});

test("patch and prune exclusions retain every independent cause", () => {
	const result = replayEligibility(kept(8_000_000, 5_000_000), [
		{ kind: "patch", record: { start: 7_000_100, bytes: 100 }, targets: [{ start: 1, bytes: 100 }] },
		{ kind: "prune", record: { start: 7_000_200, bytes: 100 }, targets: [null] },
		{ kind: "patch", record: { start: 1, bytes: 100 }, targets: [{ start: 2, bytes: 100 }] },
	]);
	expect(result.causes).toEqual(["patch-before-cut", "prune-before-cut", "tail-window"]);
	expect(result.eligible).toBe(false);
});

test("selection uses total-compaction octiles, longest user gap and unique nearest stops", () => {
	const stops = Array.from({ length: 32 }, (_, index) => stop(index + 1));
	stops[31]!.eligible = false;
	stops[31]!.exclusion = "tail-window";
	stops[19]!.position.position = { kind: "none" };
	for (let index = 0; index < stops.length; index++) {
		if (index !== 19) stops[index]!.position.position = { kind: "none" };
	}
	stops[19]!.position.position = {
		kind: "entry",
		id: "held",
		line: { id: "held", index: 0, start: 1, bytes: 10, digest: "0".repeat(64) },
	};
	const selected = selectReplayStops(stops, [1, 45, 291, 300]).filter(row => row.comparison);
	expect(selected.map(row => row.k)).toEqual([4, 8, 12, 16, 19, 20, 24, 28, 29, 31]);
	expect(selected.find(row => row.k === 31)!.selectionReasons).toContain("newest");
	expect(selected.find(row => row.k === 29)!.selectionReasons).toContain("longest-user-gap");
});

test("card replacement changes only an octile choice nearest the middle", () => {
	const stops = Array.from({ length: 40 }, (_, index) => ({ ...stop(index + 1), cards: index === 20 ? 1 : 0 }));
	const selected = selectReplayStops(stops, [1, 381, 390]).filter(row => row.comparison);
	expect(selected).toHaveLength(10);
	expect(selected.find(row => row.k === 21)!.selectionReasons).toContain("card-replacement");
	expect(selected.some(row => row.k === 20)).toBe(false);
	expect(selected.some(row => row.selectionReasons.includes("newest"))).toBe(true);
});

test("ineligible named stops use a predecessor and impossible selections fail closed", () => {
	const stops = Array.from({ length: 40 }, (_, index) => stop(index + 1));
	stops[37]!.eligible = false;
	const chosen = selectReplayStops(stops, [1, 381, 390]);
	expect(chosen.find(row => row.k === 37)!.selectionReasons).toContain("longest-user-gap");
	expect(() => selectReplayStops(stops.slice(0, 9), [1, 80])).toThrow();
	for (const row of stops) row.cards = 0;
	expect(() => selectReplayStops(stops, [1, 381, 390])).toThrow();
});

test("overlapping required stops keep their reasons and fill ten unique choices near the middle", () => {
	const stops = Array.from({ length: 40 }, (_, index) => stop(index + 1));
	const chosen = selectReplayStops(stops, [1, 401]).filter(row => row.comparison);
	expect(chosen.map(row => row.k)).toEqual([5, 10, 15, 19, 20, 21, 25, 30, 35, 40]);
	expect(chosen.find(row => row.k === 40)!.selectionReasons).toEqual([
		"newest",
		"longest-user-gap",
		"held-position-before-cut",
	]);
	expect(chosen.find(row => row.k === 19)!.selectionReasons).toEqual(["overlap-fill"]);
	expect(chosen.find(row => row.k === 21)!.selectionReasons).toEqual(["overlap-fill"]);
});

test("card replacement protects an overlap fill closer to the middle than every octile", () => {
	const stops = Array.from({ length: 40 }, (_, index) => ({ ...stop(index + 1), cards: index === 21 ? 1 : 0 }));
	const chosen = selectReplayStops(stops, [1, 201, 210]).filter(row => row.comparison);
	expect(chosen.map(row => row.k)).toEqual([5, 10, 15, 20, 21, 22, 25, 30, 35, 40]);
	expect(chosen.find(row => row.k === 21)!.selectionReasons).toEqual(["overlap-fill"]);
	expect(chosen.find(row => row.k === 22)!.selectionReasons).toEqual(["card-replacement"]);
	expect(chosen.some(row => row.k === 19)).toBe(false);
});
