import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	EVENT_LOOP_SLICE_MS,
	mapInSlices,
	nextSlice,
	parseJsonBytesInSlices,
	readJsonInSlices,
	runInSlices,
	sliceExpired,
} from "@oh-my-pi/pi-utils/event-loop-slice";

const UNIT_MS = 4;
/** Units one slice runs: the check before a unit ends the slice once the budget is used. */
const UNITS_PER_SLICE = Math.ceil(EVENT_LOOP_SLICE_MS / UNIT_MS);

/** A clock that advances only when a unit of work says it ran. */
function mockWorkClock(): { spend: (ms: number) => void } {
	let now = 1_000;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	return { spend: ms => (now += ms) };
}

/**
 * Numbers the event loop's turns, so a test can see which units ran in the same turn. It ticks in
 * the check phase and in the timers phase, since a release can come from either.
 */
function countTurns(): { turn: () => number; stop: () => void } {
	let turn = 0;
	let running = true;
	const tick = () => {
		turn++;
		if (running) setImmediate(tick);
	};
	const timerTick = () => {
		turn++;
		if (running) setTimeout(timerTick, 0);
	};
	setImmediate(tick);
	setTimeout(timerTick, 0);
	return { turn: () => turn, stop: () => (running = false) };
}

function sliceSizes(unitTurns: number[]): number[] {
	return [...Map.groupBy(unitTurns, turn => turn).values()].map(units => units.length);
}

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	// A close that fake timers scheduled is dropped with them; close the slice so the next test starts fresh.
	await nextSlice();
});

describe("mapInSlices", () => {
	it("returns to the event loop once a slice has used its budget, so timers and sockets are not held for the whole pass", async () => {
		const clock = mockWorkClock();
		const turns = countTurns();
		const unitTurns: number[] = [];
		const items = Array.from({ length: UNITS_PER_SLICE * 3 }, (_, index) => index);
		const out = await mapInSlices(items, value => {
			unitTurns.push(turns.turn());
			clock.spend(UNIT_MS);
			return value * 2;
		});
		turns.stop();
		expect(out).toEqual(items.map(value => value * 2));
		expect(sliceSizes(unitTurns)).toEqual([UNITS_PER_SLICE, UNITS_PER_SLICE, UNITS_PER_SLICE]);
	});

	it("shares one slice between concurrent passes instead of giving each pass a full budget", async () => {
		const clock = mockWorkClock();
		const turns = countTurns();
		const unitTurns: number[] = [];
		const unit = () => {
			unitTurns.push(turns.turn());
			clock.spend(UNIT_MS);
		};
		const items = Array.from({ length: UNITS_PER_SLICE * 2 }, (_, index) => index);
		await Promise.all([mapInSlices(items, unit), mapInSlices(items, unit)]);
		turns.stop();
		expect(unitTurns).toHaveLength(items.length * 2);
		expect(Math.max(...sliceSizes(unitTurns))).toBe(UNITS_PER_SLICE);
	});

	it("lets a short pass run while a long one is still going, so concurrent passes take the budget in turn", async () => {
		const clock = mockWorkClock();
		const turns = countTurns();
		const longUnits: number[] = [];
		const shortUnits: number[] = [];
		const unit = (into: number[]) => () => {
			into.push(turns.turn());
			clock.spend(UNIT_MS);
		};
		const long = Array.from({ length: UNITS_PER_SLICE * 10 }, (_, index) => index);
		const short = Array.from({ length: UNITS_PER_SLICE }, (_, index) => index);
		await Promise.all([mapInSlices(long, unit(longUnits)), mapInSlices(short, unit(shortUnits))]);
		turns.stop();
		expect(longUnits).toHaveLength(long.length);
		expect(shortUnits).toHaveLength(short.length);
		// The short pass finishes within a few turns, long before the long pass's last unit.
		expect(Math.max(...shortUnits)).toBeLessThan(Math.max(...longUnits) - UNITS_PER_SLICE);
		expect(Math.max(...sliceSizes([...longUnits, ...shortUnits]))).toBe(UNITS_PER_SLICE);
	});

	it("admits a unit at the first check after a turn, however long other work in that turn took", async () => {
		const clock = mockWorkClock();
		// Open a slice, then wait for the turn that closes it.
		expect(sliceExpired()).toBe(false);
		await nextSlice();
		// Other work holds the new turn for several slice budgets before the pass resumes.
		clock.spend(EVENT_LOOP_SLICE_MS * 5);
		// Counting that work against the pass would make it yield on every turn and never finish.
		expect(sliceExpired()).toBe(false);
		clock.spend(EVENT_LOOP_SLICE_MS);
		expect(sliceExpired()).toBe(true);
	});

	it("opens no second slice in one pass through the event loop, so other work and a slice together cannot hold off due timers", async () => {
		// Real time: the timers' 1 ms clamp must pass while the slice works.
		const busy = (ms: number) => {
			const start = performance.now();
			while (performance.now() - start < ms) {}
		};
		let timerTurns = 0;
		let counting = true;
		const countTimers = () => {
			if (!counting) return;
			timerTurns++;
			setTimeout(countTimers, 0);
		};
		setTimeout(countTimers, 0);
		await new Promise(resolve => setTimeout(resolve, 5));
		const unitTimerTurns: Record<string, number> = {};
		// The first pass runs one unit longer than a slice's budget, in this pass through the event loop.
		const first = mapInSlices(["first"], name => {
			unitTimerTurns[name] = timerTurns;
			busy(EVENT_LOOP_SLICE_MS + 2);
		});
		// Other work later in the same pass resumes a second pass before the timers run again.
		const second = new Promise<void>(resolve => {
			setImmediate(() => {
				void mapInSlices(["second"], name => {
					unitTimerTurns[name] = timerTurns;
				}).then(() => resolve());
			});
		});
		await Promise.all([first, second]);
		counting = false;
		// The second pass's unit waited for the timers.
		expect(unitTimerTurns.second).toBeGreaterThan(unitTimerTurns.first);
	});

	it("runs a timer that fell due during a slice before the same pass's next slice", async () => {
		// Real time: each unit outlasts a slice's budget and the timers' 1 ms clamp.
		const busy = (ms: number) => {
			const start = performance.now();
			while (performance.now() - start < ms) {}
		};
		let fired = false;
		const seen: boolean[] = [];
		await mapInSlices([0, 1, 2], index => {
			if (index > 0) seen.push(fired);
			fired = false;
			setTimeout(() => (fired = true), 0);
			busy(EVENT_LOOP_SLICE_MS + 2);
		});
		// Each unit spent a slice, so the pass's release waited for the timers.
		expect(seen).toEqual([true, true]);
	});

	it("opens no new slice before the timers close one that held the loop for its budget, however many check phases run first", async () => {
		// Real time: the slice must hold the loop for its budget, as a refresh's slices do.
		const busy = (ms: number) => {
			const start = performance.now();
			while (performance.now() - start < ms) {}
		};
		// Hold back the slice's close and the release's timer leg, as a loop whose timers run late does.
		const held: Array<() => void> = [];
		const realSetTimeout = globalThis.setTimeout;
		const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...args: unknown[]) => void,
			ms?: number,
			...args: unknown[]
		) => {
			if (callback.name === "closeSlice" || callback.name === "releaseWaiters") {
				held.push(() => callback(...args));
				return 0;
			}
			return realSetTimeout(callback, ms, ...args);
		}) as unknown as typeof setTimeout);
		const turns = countTurns();
		const unitTurns: number[] = [];
		const pass = mapInSlices(
			Array.from({ length: UNITS_PER_SLICE * 2 }, (_, index) => index),
			() => {
				unitTurns.push(turns.turn());
				busy(UNIT_MS);
			},
		);
		// Fifty passes through the check phase go by with the close held back.
		while (turns.turn() < 50) await new Promise(resolve => setImmediate(resolve));
		const unitsWhileHeld = unitTurns.length;
		timers.mockRestore();
		for (const run of held.splice(0)) run();
		await pass;
		turns.stop();
		// One slice ran while the close was held: its units share a turn (a preempted process can
		// spend the budget in fewer than three of them), and the rest waited for the close.
		expect(new Set(unitTurns.slice(0, unitsWhileHeld)).size).toBe(1);
		expect(unitsWhileHeld).toBeLessThan(UNITS_PER_SLICE * 2);
		expect(unitTurns).toHaveLength(UNITS_PER_SLICE * 2);
	});

	it("lets a late close end only its own slice, so the next slice still waits for the timers that fell due in it", async () => {
		/** Holds the loop for `ms` of real time. */
		const holdReal = (ms: number) => {
			const start = process.hrtime.bigint();
			while (process.hrtime.bigint() - start < BigInt(ms * 1_000_000)) {}
		};
		await new Promise(resolve => setTimeout(resolve, 5));
		// Numbers macrotasks in the timers and the check phase, so a slice is the units between two ticks.
		let macro = 0;
		let running = true;
		const immediateTick = () => {
			macro++;
			if (running) setImmediate(immediateTick);
		};
		const timerTick = () => {
			macro++;
			if (running) setTimeout(timerTick, 0);
		};
		setImmediate(immediateTick);
		setTimeout(timerTick, 0);
		let slice = -1;
		let lastMacro = -1;
		let fired = false;
		let firedAtThirdSlice: boolean | undefined;
		const { promise, resolve } = Promise.withResolvers<Promise<unknown>>();
		setTimeout(() => {
			// In a timers phase: the first slice opens here and spends its budget.
			const pass = mapInSlices(
				Array.from({ length: 12 }, (_, index) => index),
				() => {
					if (macro !== lastMacro) {
						lastMacro = macro;
						slice++;
						if (slice === 1) setTimeout(() => (fired = true), 0);
						if (slice === 2) firedAtThirdSlice = fired;
					}
					holdReal(UNIT_MS);
				},
			);
			// After the check-phase leg's first look, hold the loop so that the next timers phase finds the
			// first slice's close, the release's timer leg and the leg's re-armed close due together: the
			// release opens the second slice there, and the re-armed close of the first runs after it.
			setImmediate(() => holdReal(5));
			resolve(pass);
		}, 0);
		await await promise;
		running = false;
		expect(firedAtThirdSlice).toBe(true);
	}, 10_000);

	it("closes a slice that a pass finished inside, so the next pass after an idle wait runs a unit at once", async () => {
		await mapInSlices([0], value => value);
		await new Promise(resolve => setTimeout(resolve, EVENT_LOOP_SLICE_MS * 2));
		expect(sliceExpired()).toBe(false);
	});

	it("ends a pass under fake timers with a clock that moves, though the timers that close slices never run", async () => {
		vi.useFakeTimers();
		let now = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => now++);
		const units = await mapInSlices(
			Array.from({ length: 500 }, (_, index) => index),
			value => value,
		);
		expect(units.length).toBe(500);
	}, 3_000);

	it("ends a pass whose fake timers are removed while it waits, though the close they set is gone", async () => {
		vi.useFakeTimers();
		let now = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => now++);
		const pass = mapInSlices(
			Array.from({ length: 50 }, (_, index) => index),
			value => value,
		);
		// The pass waits for its next turn. Real time moves on while the fake clock stands still, so once
		// fake timers go, the open slice has held the loop past its budget by the real clock, and the
		// close it set went with them.
		let spin = 0;
		for (let i = 0; i < 30_000_000; i++) spin += i;
		vi.useRealTimers();
		expect((await pass).length).toBe(50);
		expect(spin).toBeGreaterThan(0);
	}, 3_000);

	it("runs to completion under fake timers, whose frozen clock never ends a slice", async () => {
		vi.useFakeTimers();
		let spin = 0;
		const out = await mapInSlices([1, 2, 3], value => {
			for (let i = 0; i < 100_000; i++) spin += i;
			return value + 1;
		});
		expect(out).toEqual([2, 3, 4]);
		expect(spin).toBeGreaterThan(0);
	});
});

describe("runInSlices", () => {
	it("ends a unit at each yield of the steps and returns their value", async () => {
		const clock = mockWorkClock();
		const turns = countTurns();
		const unitTurns: number[] = [];
		function* steps(): Generator<void, string, undefined> {
			for (let index = 0; index < UNITS_PER_SLICE * 2; index++) {
				yield;
				unitTurns.push(turns.turn());
				clock.spend(UNIT_MS);
			}
			return "done";
		}
		expect(await runInSlices(steps())).toBe("done");
		turns.stop();
		expect(sliceSizes(unitTurns)).toEqual([UNITS_PER_SLICE, UNITS_PER_SLICE]);
	});
});

describe("readJsonInSlices", () => {
	// About 10 MB: its decode and parse outlast the timers' 1 ms clamp on any machine, so a timer set
	// before them is due when the slicer next looks. The tests' mocked clocks decide when a slice is spent.
	const body = JSON.stringify(
		Array.from({ length: 150_000 }, (_, index) => ({
			id: `model-${index}`,
			name: `Model ${index}`,
			window: index,
		})),
	);
	/** Holds the loop for `ms` of real time, whatever the mocked `performance.now()` says. */
	const holdReal = (ms: number) => {
		const start = process.hrtime.bigint();
		while (process.hrtime.bigint() - start < BigInt(ms * 1_000_000)) {}
	};

	it("parses each fetched payload in a slice of its own, so two that arrive together do not hold off due timers", async () => {
		// Both bodies are read first, so the parses' order against the timer depends only on the slicer.
		const bodies = await Promise.all(
			[new Response(body), new Response(body)].map(response => response.arrayBuffer()),
		);
		await new Promise(resolve => setTimeout(resolve, 5));
		// The clock moves only inside a parse, by 11 ms, which the parse also holds the loop for in real
		// time: the decode never spends the slice, whatever the load, and the parse always does.
		let now = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		let fired = false;
		setTimeout(() => (fired = true), 0);
		// Whether the timer had fired when each payload's parse started.
		const firedAtParse: boolean[] = [];
		const parse = JSON.parse;
		vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
			if (text.length === body.length) {
				firedAtParse.push(fired);
				now += 11;
				holdReal(11);
			}
			return parse(text, reviver);
		});
		const parsed = await Promise.all(bodies.map(bytes => parseJsonBytesInSlices(bytes)));
		expect(parsed.map(payload => (payload as unknown[]).length)).toEqual([150_000, 150_000]);
		// The first parse ran before the timer; the second waited for it.
		expect(firedAtParse).toEqual([false, true]);
	});

	it("reads a response's body and parses it as JSON", async () => {
		expect(await readJsonInSlices(new Response('{"rows":[1,2,3]}'))).toEqual({ rows: [1, 2, 3] });
		await expect(readJsonInSlices(new Response("{"))).rejects.toBeInstanceOf(SyntaxError);
	});

	it("lets due timers run between a payload's decode and its parse once the decode has spent the slice", async () => {
		await new Promise(resolve => setTimeout(resolve, 5));
		// Each clock read is 11 ms of work: the check after the decode finds the slice spent.
		let now = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => (now += 11));
		// The decode sets a timer and holds the loop past a slice's budget in real time, so the timer
		// is due when the slicer next looks.
		let fired = false;
		const decode = TextDecoder.prototype.decode;
		vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
			this: TextDecoder,
			...args: Parameters<TextDecoder["decode"]>
		) {
			const text = decode.apply(this, args);
			if (text.length === body.length) {
				setTimeout(() => (fired = true), 0);
				holdReal(EVENT_LOOP_SLICE_MS + 1);
			}
			return text;
		});
		let firedAtParse: boolean | undefined;
		const parse = JSON.parse;
		vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
			if (text.length === body.length) firedAtParse = fired;
			return parse(text, reviver);
		});
		const payload = await readJsonInSlices(new Response(body));
		expect((payload as unknown[]).length).toBe(150_000);
		// The payload went through JSON.parse of its decoded text, not through response.json().
		expect(firedAtParse).toBeDefined();
		expect(firedAtParse).toBe(true);
	});
});

describe("a clock that moves under an open slice", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/**
	 * A test that installs fake timers over a slice an earlier one left open drops that slice's close, which was a
	 * timer of the real clock, and reads the clock back to zero, which the check takes as a mocked clock put back.
	 * The slice stays open at that zero. The test's own `advanceTimersByTime` then moves the clock a period on,
	 * and the next check reads a budget spent a period ago. The pass waits for the next slice, whose two releases
	 * are both timers the fake clock holds, so it stops until the test advances them again. A test waiting for
	 * that pass never gets its answer: `agent-session-retry-fallback.test.ts` hung 900 s in its first wait for
	 * `model_changed` (run 20261229T014815Z-f0440def-70c4), the pass parked before its first endpoint read.
	 *
	 * Readings behind this row (bun 1.4.5, run 20261229T082242Z-a13e21a7-...): at `useFakeTimers`
	 * `performance.now()` and `process.hrtime.bigint()` both read 0, a real timer armed before the install never
	 * runs, `setImmediate` never runs, and a `setTimeout(…, 0)` armed after it runs only on an advance.
	 */
	it("runs a sliced pass to its end when an advance moves the clock past an open slice's start", async () => {
		// A slice another test left open: its close is a timer of the real clock, which the install below drops.
		expect(sliceExpired()).toBe(false);
		vi.useFakeTimers();
		// The clock reads 0 here, behind the slice's start, so the check puts the slice's start back to 0.
		expect(sliceExpired()).toBe(false);
		// The test's own advance, as the 4b row's `advanceTimersByTime(PERIOD)` is. It runs no close: the slice
		// opened before the install, and the branch above arms no timer.
		vi.advanceTimersByTime(30 * 60 * 1000);
		let steps = 0;
		const pass = runInSlices(
			(function* () {
				for (let step = 0; step < 3; step++) {
					steps++;
					yield;
				}
				return "done";
			})(),
		);
		// Turns of the loop, no further advance: the pass must end on its own. Microtasks alone, so the race
		// reads what the pass does without the fake clock's timers, and a parked pass ends the row in
		// milliseconds instead of at the file's bound.
		let turns = 0;
		const ended = await Promise.race([
			pass,
			(async () => {
				for (; turns < 500; turns++) await Promise.resolve();
				return `STALL steps=${steps} turns=${turns} timers=${vi.getTimerCount()}`;
			})(),
		]);
		expect(ended).toBe("done");
		expect(steps).toBe(3);
	});
});
