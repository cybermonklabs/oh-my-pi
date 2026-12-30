import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";

export type PauseVerdict =
	| { pause: "possible"; possiblePauseMs: number }
	| { pause: "unknown" }
	| { pause?: undefined };

export interface PauseWitnessLease {
	classifyTick(D: number, T: number, nextDeadline: number): PauseVerdict;
	classifySnapshot(D: number, T: number): PauseVerdict;
	release(): void;
}

export interface PauseWitnessConfig {
	intervalMs: number;
	thresholdMs: number;
	now: () => number;
}

export type PauseWitnessFactory = (config: PauseWitnessConfig) => PauseWitnessLease;

export const LOOP_PAUSE_WORKER_ARG = "__omp_worker_loop_pause";
const PROTOCOL_VERSION = 1;
const STARTUP_MS = 2000;
const SMOKE_STARTUP_MS = 30_000;
const RELAUNCH_MS = 30_000;
const MAX_CLOCK_MS = 2 ** 33;
const MAX_SAMPLE_US = MAX_CLOCK_MS * 1000;
const MAX_SEQUENCE = (1n << 63n) - 2n;
const STRETCH_CAPACITY = 8;
const CONTROL_BYTES = 16;

export const IDLE = 0;
export const PENDING = 1;
export const STOP = 2;
export const CONTROL = { request: 0, published: 1, failed: 2 } as const;
export const RECORD = { sequence: 0, first: 1, last: 2, evictedEnd: 3, head: 4, count: 5, stretches: 6 } as const;
const BUFFER_BYTES = CONTROL_BYTES + (RECORD.stretches + 2 * STRETCH_CAPACITY) * BigInt64Array.BYTES_PER_ELEMENT;

export type PauseWitnessRoute = "cli-inbox" | "direct";
export interface PauseWitnessInit {
	type: "init";
	buffer: SharedArrayBuffer;
	beatMs: number;
	thresholdMs: number;
}
export interface PauseWitnessReady {
	type: "ready";
	version: number;
	route: PauseWitnessRoute;
	first: bigint;
}

export function witnessViews(buffer: SharedArrayBuffer) {
	return {
		control: new Int32Array(buffer, 0, CONTROL_BYTES / Int32Array.BYTES_PER_ELEMENT),
		record: new BigInt64Array(buffer, CONTROL_BYTES),
	};
}

function validClock(ms: number): boolean {
	return ms >= 0 && ms < MAX_CLOCK_MS;
}

export function runPauseWitnessHeartbeat(
	{ buffer, beatMs, thresholdMs }: PauseWitnessInit,
	route: PauseWitnessRoute,
	ready: (message: PauseWitnessReady) => void,
	now: () => number,
): void {
	const { control, record } = witnessViews(buffer);
	if (Atomics.load(control, CONTROL.request) === STOP) return;

	let sequence = 0n;
	let previous: number | undefined;
	let previousMicros = 0n;
	let oldest = 0;
	let count = 0;
	function publish(raw: number): boolean {
		if (!validClock(raw) || (previous !== undefined && raw < previous) || sequence === MAX_SEQUENCE) {
			Atomics.store(control, CONTROL.failed, 1);
			return false;
		}
		const micros = BigInt(Math.round(raw * 1000));
		Atomics.store(record, RECORD.sequence, sequence + 1n);
		if (previous === undefined) {
			Atomics.store(record, RECORD.first, micros);
			Atomics.store(record, RECORD.evictedEnd, -1n);
		} else if (raw - previous > thresholdMs) {
			const index = RECORD.stretches + ((oldest + count) % STRETCH_CAPACITY) * 2;
			if (count === STRETCH_CAPACITY) {
				Atomics.store(record, RECORD.evictedEnd, Atomics.load(record, index + 1));
				oldest = (oldest + 1) % STRETCH_CAPACITY;
			} else {
				count++;
			}
			Atomics.store(record, index, previousMicros);
			Atomics.store(record, index + 1, micros);
			Atomics.store(record, RECORD.head, BigInt(oldest));
			Atomics.store(record, RECORD.count, BigInt(count));
		}
		Atomics.store(record, RECORD.last, micros);
		sequence += 2n;
		Atomics.store(record, RECORD.sequence, sequence);
		previous = raw;
		previousMicros = micros;
		return true;
	}

	if (!publish(now())) return;
	Atomics.store(control, CONTROL.published, 1);
	ready({ type: "ready", version: PROTOCOL_VERSION, route, first: previousMicros });

	for (;;) {
		let request = Atomics.load(control, CONTROL.request);
		if (request === IDLE) {
			// A request between the load and wait changes the operand and prevents sleeping on it.
			Atomics.wait(control, CONTROL.request, request, beatMs);
			request = Atomics.load(control, CONTROL.request);
		}
		if (request === STOP || !publish(now())) return;
		if (request === PENDING && Atomics.compareExchange(control, CONTROL.request, PENDING, IDLE) === PENDING) {
			Atomics.notify(control, CONTROL.request);
		}
	}
}

type Bounds = { low: number; high: number };
type Stretch = { start: number; end: number };
interface HeartbeatSnapshot {
	sequence: bigint;
	first: number;
	last: number;
	evictedEnd: number;
	stretches: Stretch[];
}

function parentBounds(ms: number): Bounds {
	return { low: Math.floor(ms * 1000) - 1, high: Math.ceil(ms * 1000) + 1 };
}

function workerBounds(micros: number, offset: Bounds): Bounds {
	return { low: micros - 1 + offset.low, high: micros + 1 + offset.high };
}

function readHeartbeat(record: BigInt64Array): HeartbeatSnapshot | undefined {
	for (let attempt = 0; attempt < 3; attempt++) {
		const sequence = Atomics.load(record, RECORD.sequence);
		if (sequence <= 0n || (sequence & 1n) !== 0n) continue;
		const first = Number(Atomics.load(record, RECORD.first));
		const last = Number(Atomics.load(record, RECORD.last));
		const evictedEnd = Number(Atomics.load(record, RECORD.evictedEnd));
		const head = Number(Atomics.load(record, RECORD.head));
		const count = Number(Atomics.load(record, RECORD.count));
		if (head < 0 || head >= STRETCH_CAPACITY || count < 0 || count > STRETCH_CAPACITY) continue;
		const stretches: Stretch[] = [];
		for (let i = 0; i < count; i++) {
			const index = RECORD.stretches + ((head + i) % STRETCH_CAPACITY) * 2;
			stretches.push({ start: Number(Atomics.load(record, index)), end: Number(Atomics.load(record, index + 1)) });
		}
		if (sequence !== Atomics.load(record, RECORD.sequence)) continue;
		if (first < 0 || last < first || last > MAX_SAMPLE_US) return;
		if (evictedEnd !== -1 && (evictedEnd < first || evictedEnd > last || count !== STRETCH_CAPACITY)) return;
		let previousEnd = Math.max(first, evictedEnd);
		for (const { start, end } of stretches) {
			if (start < previousEnd || end < start || end > last) return;
			previousEnd = end;
		}
		return { sequence, first, last, evictedEnd, stretches };
	}
}

const unknownPause: PauseVerdict = Object.freeze({ pause: "unknown" });

function coversLeading(snapshot: HeartbeatSnapshot, D: Bounds, offset: Bounds): boolean {
	return workerBounds(Math.max(snapshot.first, snapshot.evictedEnd), offset).high <= D.low;
}

function verdict(
	snapshot: HeartbeatSnapshot | undefined,
	D: Bounds,
	T: Bounds,
	offset: Bounds,
	completed = false,
): PauseVerdict {
	if (!snapshot || !coversLeading(snapshot, D, offset)) return unknownPause;
	if (!completed && workerBounds(snapshot.last, offset).low < T.high) return unknownPause;

	let overlap = 0;
	let ambiguous = false;
	for (const stretch of snapshot.stretches) {
		const start = workerBounds(stretch.start, offset);
		const end = workerBounds(stretch.end, offset);
		if (end.high <= D.low || start.low >= T.high) continue;
		const guaranteed = Math.min(T.low, end.low) - Math.max(D.high, start.high);
		if (guaranteed > 0) overlap += guaranteed;
		else ambiguous = true;
	}
	if (overlap > 0) return { pause: "possible", possiblePauseMs: Math.floor(overlap / 1000) };
	return ambiguous ? unknownPause : {};
}

const entries = new Map<string, WitnessEntry>();

class WitnessEntry {
	readonly buffer = new SharedArrayBuffer(BUFFER_BYTES);
	readonly views = witnessViews(this.buffer);
	worker?: Worker;
	startup?: Timer;
	offset?: Bounds;
	route?: PauseWitnessRoute;
	dead = false;
	closed = false;
	leases = 0;

	constructor(readonly key: string | undefined) {}

	/**
	 * Starts the worker and brackets its first beat between two parent clock reads. The parent reads
	 * the end of the bracket in a `message` handler, so the bracket also includes parent event-loop
	 * latency after `postMessage`. A wide bracket only lowers evidence quality: the verdict subtracts
	 * the width, so more warnings carry `pause: "unknown"`, and a plain line still needs guaranteed
	 * disjointness. A bracket wider than `startupMs`, or no reply within it, retires the entry.
	 */
	launch(beatMs: number, thresholdMs: number, startupMs = STARTUP_MS): void {
		const { control, record } = this.views;
		let a = Number.NaN;
		try {
			const host = workerHostEntry();
			const worker = host
				? new Worker(host, { type: "module", argv: [LOOP_PAUSE_WORKER_ARG] })
				: new Worker(new URL("./loop-pause-witness-entry.ts", import.meta.url).href, { type: "module" });
			this.worker = worker;
			const expectedRoute = host ? "cli-inbox" : "direct";
			worker.addEventListener("message", ({ data }: MessageEvent<Partial<PauseWitnessReady> | null>) => {
				if (this.dead || this.offset) return;
				if (
					data?.type !== "ready" ||
					data.version !== PROTOCOL_VERSION ||
					data.route !== expectedRoute ||
					typeof data.first !== "bigint" ||
					data.first < 0n ||
					data.first > MAX_SAMPLE_US ||
					Atomics.load(control, CONTROL.published) !== 1 ||
					data.first !== Atomics.load(record, RECORD.first)
				) {
					this.retire();
					return;
				}
				const b = performance.now();
				if (
					!validClock(a) ||
					!validClock(b) ||
					b < a ||
					b - a > startupMs ||
					Atomics.load(control, CONTROL.failed)
				) {
					this.retire();
					return;
				}
				const first = Number(data.first);
				this.offset = { low: parentBounds(a).low - (first + 1), high: parentBounds(b).high - (first - 1) };
				this.route = data.route;
				clearTimeout(this.startup);
				this.startup = undefined;
			});
			worker.addEventListener("error", () => this.retire());
			worker.addEventListener("messageerror", () => this.retire());
			worker.addEventListener("close", () => {
				this.closed = true;
				this.retire();
			});
			worker.unref();
			this.startup = setTimeout(() => this.retire(), startupMs).unref();
			const init: PauseWitnessInit = { type: "init", buffer: this.buffer, beatMs, thresholdMs };
			a = performance.now();
			worker.postMessage(init);
		} catch {
			this.retire();
		}
	}

	isReady(): boolean {
		if (!this.dead && Atomics.load(this.views.control, CONTROL.failed)) this.retire();
		return !this.dead && this.offset !== undefined;
	}

	snapshot(): HeartbeatSnapshot | undefined {
		if (!this.isReady()) return;
		const snapshot = readHeartbeat(this.views.record);
		if (this.isReady()) return snapshot;
	}

	retire(): void {
		if (this.dead) return;
		this.dead = true;
		if (this.key !== undefined && entries.get(this.key) === this) entries.delete(this.key);
		try {
			clearTimeout(this.startup);
		} catch {
			/* Continue to release the worker. */
		}
		if (!this.worker) return;
		try {
			Atomics.store(this.views.control, CONTROL.request, STOP);
		} catch {
			/* Terminate even if signaling fails. */
		}
		try {
			Atomics.notify(this.views.control, CONTROL.request);
		} catch {
			/* Terminate even if signaling fails. */
		}
		try {
			this.worker.terminate();
		} catch {
			/* The worker may have closed already. */
		}
	}
}

/** Shares one live entry per key, exactly as a fresh lease does, and counts this lease on it. */
function acquire(key: string, beatMs: number, thresholdMs: number): WitnessEntry {
	let entry = entries.get(key);
	if (entry) entry.isReady();
	entry = entries.get(key);
	if (!entry) {
		entry = new WitnessEntry(key);
		entries.set(key, entry);
		entry.launch(beatMs, thresholdMs);
	}
	entry.leases++;
	return entry;
}

function releaseEntry(entry: WitnessEntry): void {
	if (--entry.leases === 0) entry.retire();
}

function claimRequest(control: Int32Array): boolean {
	if (Atomics.compareExchange(control, CONTROL.request, IDLE, PENDING) !== IDLE) return false;
	Atomics.notify(control, CONTROL.request);
	return true;
}

/**
 * Leases share one heartbeat worker per `(beatMs, thresholdMs)`. The worker's startup bracket (see
 * {@link WitnessEntry.launch}) includes parent event-loop latency, so a busy start widens it and
 * yields more `unknown` warnings, never a false plain line. A dead entry (slow or invalid ready,
 * failure or close) answers `unknown`. An admitted tick relaunches it through the shared cache at
 * most once per 30 s on the lease clock and still answers `unknown` for that tick. Stop and exit
 * classify snapshots only and never relaunch.
 */
export const productionPauseWitness: PauseWitnessFactory = ({ intervalMs, thresholdMs, now }) => {
	const beatMs = Math.min(intervalMs, 50, thresholdMs / 4);
	// Linux's monotonic clock is the verified common timebase and excludes host suspend.
	if (beatMs < 1 || process.platform !== "linux") {
		return { classifyTick: () => unknownPause, classifySnapshot: () => unknownPause, release() {} };
	}
	const key = `${beatMs}/${thresholdMs}`;
	let witness = acquire(key, beatMs, thresholdMs);
	let acquiredAt = now();
	let released = false;
	function relaunch(): boolean {
		if (released || witness.isReady() || !witness.dead || now() - acquiredAt < RELAUNCH_MS) return false;
		const dead = witness;
		witness = acquire(key, beatMs, thresholdMs);
		acquiredAt = now();
		releaseEntry(dead);
		return true;
	}
	return {
		classifyTick(D, T, nextDeadline) {
			if (relaunch()) return unknownPause;
			const offset = witness.offset;
			const { control } = witness.views;
			if (released || !witness.isReady() || !offset || !validClock(D) || !validClock(T) || D >= T)
				return unknownPause;
			const atStart = Atomics.load(control, CONTROL.request);
			const d = parentBounds(D);
			const t = parentBounds(T);
			const initial = witness.snapshot();
			if (initial && workerBounds(initial.last, offset).low >= t.high) return verdict(initial, d, t, offset);
			if (atStart === PENDING) return verdict(witness.snapshot(), d, t, offset);
			if (
				atStart !== IDLE ||
				!initial ||
				!coversLeading(initial, d, offset) ||
				nextDeadline <= now() ||
				!witness.isReady()
			)
				return unknownPause;
			if (!claimRequest(control)) return unknownPause;
			if (Atomics.load(control, CONTROL.request) === PENDING) {
				const timeout = Math.min(5, nextDeadline - now());
				if (timeout > 0) Atomics.wait(control, CONTROL.request, PENDING, timeout);
			}
			// The issuer may credit completion only before the record it will classify.
			const completed = Atomics.load(control, CONTROL.request) === IDLE;
			return verdict(witness.snapshot(), d, t, offset, completed);
		},
		classifySnapshot(D, T) {
			const offset = witness.offset;
			if (released || !witness.isReady() || !offset || !validClock(D) || !validClock(T) || D >= T)
				return unknownPause;
			return verdict(witness.snapshot(), parentBounds(D), parentBounds(T), offset);
		},
		release() {
			if (released) return;
			released = true;
			releaseEntry(witness);
		},
	};
};

export async function smokeTestLoopPauseWitness(expectedRoute: PauseWitnessRoute): Promise<PauseWitnessRoute> {
	const entry = new WitnessEntry(undefined);
	const { control } = entry.views;
	const { promise: deadline, reject } = Promise.withResolvers<never>();
	// The deadline outlasts the startup budget: a compiled binary cold-starts its worker slowly.
	const timeout = setTimeout(() => reject(new Error("loop-pause witness smoke timed out")), 40_000);
	let finished = false;
	async function check(): Promise<PauseWitnessRoute> {
		while (!entry.route && !entry.dead && !finished) await Bun.sleep(1);
		if (entry.route !== expectedRoute)
			throw new Error(`loop-pause witness route: expected ${expectedRoute}, got ${entry.route}`);
		let initial = entry.snapshot();
		while (!initial && !entry.dead && !finished) {
			await Bun.sleep(1);
			initial = entry.snapshot();
		}
		if (!initial || !claimRequest(control)) throw new Error("loop-pause witness smoke could not request a beat");
		while (!entry.dead && !finished) {
			if (Atomics.load(control, CONTROL.request) === IDLE) {
				const later = entry.snapshot();
				if (later && later.sequence > initial.sequence && later.last > initial.last) break;
			}
			await Bun.sleep(1);
		}
		if (entry.dead || finished) throw new Error("loop-pause witness smoke lost its worker before a fresh beat");
		entry.retire();
		while (!entry.closed && !finished) await Bun.sleep(1);
		return entry.route;
	}
	try {
		entry.launch(25, 200, SMOKE_STARTUP_MS);
		return await Promise.race([check(), deadline]);
	} finally {
		finished = true;
		clearTimeout(timeout);
		entry.retire();
	}
}
