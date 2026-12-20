import type { ByteRange, ReplayStop } from "./contracts";

export interface ReplayMutation {
	kind: "patch" | "prune";
	record: ByteRange;
	targets: (ByteRange | null)[];
}
/** A compaction stop's lines as byte ranges of the session through its compaction entry, which ends at byte `end`. */
export interface ReplayStopLines {
	end: number;
	/** The open's first entry: the compaction's first kept entry, the entry after its replay-through entry, or the compaction itself. */
	cut: ByteRange;
	/** The line of the compaction's `firstKeptEntryId`; null where that id is empty. */
	firstKept: ByteRange | null;
	/** The line of the compaction's `providerReplayThroughEntryId`; null where that id is empty. */
	replayThrough: ByteRange | null;
	/** The compaction entry's own line. */
	compaction: ByteRange;
}
export interface ReplayEligibility {
	eligible: boolean;
	exclusion: ReplayStop["exclusion"];
	walk: ByteRange[];
	causes: Exclude<ReplayStop["exclusion"], null>[];
}

export function replayEligibility(stop: ReplayStopLines, mutations: readonly ReplayMutation[]): ReplayEligibility {
	const { end, cut } = stop;
	// Where the head's walk back from the end stops: a native compaction without a first kept entry stops at its
	// replay-through entry, before the cut, or at itself where it names none.
	const walkStop = stop.firstKept ?? stop.replayThrough ?? stop.compaction;
	if (
		!Number.isSafeInteger(end) ||
		end <= 0 ||
		[cut, walkStop].some(line => line.start < 0 || line.bytes <= 0 || line.start + line.bytes > end)
	)
		throw new Error("Invalid replay stop geometry");
	const causes: ReplayEligibility["causes"] = [];
	for (const mutation of mutations) {
		if (mutation.record.start < cut.start || mutation.record.start >= end) continue;
		if (!mutation.targets.some(target => target === null || target.start < cut.start || target.start >= end))
			continue;
		const cause = mutation.kind === "patch" ? "patch-before-cut" : "prune-before-cut";
		if (!causes.includes(cause)) causes.push(cause);
	}
	const walk: ByteRange[] = [];
	let found = false;
	for (let bytes = 512 * 1024; end - bytes >= end / 2; bytes *= 4) {
		const start = end - bytes;
		walk.push({ start, bytes });
		// The head reads this window from byte `start - 1` and visits only the lines that start at or after `start`.
		if (walkStop.start >= start) {
			found = true;
			break;
		}
	}
	if (!found) causes.push("tail-window");
	return { eligible: causes.length === 0, exclusion: causes[0] ?? null, walk, causes };
}

export function selectReplayStops(stops: readonly ReplayStop[], userEntryIndexes: readonly number[]): ReplayStop[] {
	if (
		stops.some(
			(stop, index) => stop.k !== index + 1 || (index > 0 && stop.entryIndex <= stops[index - 1]!.entryIndex),
		)
	)
		throw new Error("Replay compactions must be in physical order");
	const eligible = stops.filter(stop => stop.eligible);
	if (eligible.length < 10) throw new Error("Replay needs ten eligible compactions");
	const selected = new Map<number, string[]>();
	const predecessor = (named: ReplayStop | undefined): ReplayStop => {
		const found = named && eligible.findLast(stop => stop.k <= named.k);
		if (!found) throw new Error("A required replay stop has no eligible predecessor");
		return found;
	};
	const add = (stop: ReplayStop, reason: string): void => {
		const reasons = selected.get(stop.k) ?? [];
		reasons.push(reason);
		selected.set(stop.k, reasons);
	};
	add(predecessor(stops.at(-1)), "newest");
	let longest = -1;
	let gapEnd: number | undefined;
	for (let index = 1; index < userEntryIndexes.length; index++) {
		const previous = userEntryIndexes[index - 1]!;
		const current = userEntryIndexes[index]!;
		if (current <= previous) throw new Error("Replay user indexes must be strictly increasing");
		if (current - previous > longest) {
			longest = current - previous;
			gapEnd = current;
		}
	}
	if (gapEnd === undefined) throw new Error("Replay needs two recorded user messages");
	add(predecessor(stops.findLast(stop => stop.entryIndex < gapEnd)), "longest-user-gap");
	const held = eligible.findLast(
		stop => stop.position.position.kind === "entry" && stop.position.position.line.start < stop.cut.start,
	);
	if (!held) throw new Error("Replay has no held-position-before-cut stop");
	add(held, "held-position-before-cut");
	const octiles: number[] = [];
	for (let index = 1; index <= 7; index++) {
		const target = Math.ceil((stops.length * index) / 8);
		let nearest: ReplayStop | undefined;
		for (const stop of eligible) {
			if (selected.has(stop.k)) continue;
			if (
				!nearest ||
				Math.abs(stop.k - target) < Math.abs(nearest.k - target) ||
				(Math.abs(stop.k - target) === Math.abs(nearest.k - target) && stop.k < nearest.k)
			)
				nearest = stop;
		}
		if (!nearest) throw new Error("Replay cannot choose seven unique octile stops");
		add(nearest, `octile-${index}`);
		octiles.push(nearest.k);
	}
	while (selected.size < 10) {
		const target = Math.ceil(stops.length / 2);
		let nearest: ReplayStop | undefined;
		for (const stop of eligible) {
			if (selected.has(stop.k)) continue;
			if (
				!nearest ||
				Math.abs(stop.k - target) < Math.abs(nearest.k - target) ||
				(Math.abs(stop.k - target) === Math.abs(nearest.k - target) && stop.k < nearest.k)
			)
				nearest = stop;
		}
		if (!nearest) throw new Error("Replay cannot fill ten unique comparison stops");
		add(nearest, "overlap-fill");
	}
	if (![...selected.keys()].some(k => stops[k - 1]!.cards > 0)) {
		const middle = (stops.length + 1) / 2;
		const replace = octiles.reduce((best, k) => (Math.abs(k - middle) < Math.abs(best - middle) ? k : best));
		let card: ReplayStop | undefined;
		for (const stop of eligible) {
			if (stop.cards === 0 || selected.has(stop.k)) continue;
			if (
				!card ||
				Math.abs(stop.k - replace) < Math.abs(card.k - replace) ||
				(Math.abs(stop.k - replace) === Math.abs(card.k - replace) && stop.k < card.k)
			)
				card = stop;
		}
		if (!card) throw new Error("Replay has no eligible card replacement");
		selected.delete(replace);
		add(card, "card-replacement");
	}
	return stops.map(stop => ({
		...stop,
		comparison: selected.has(stop.k),
		selectionReasons: [...(selected.get(stop.k) ?? [])],
	}));
}
