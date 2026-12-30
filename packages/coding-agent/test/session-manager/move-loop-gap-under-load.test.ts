/**
 * A 50 MB session move keeps the event loop running while the disk is busy.
 *
 * A 10 ms `setInterval` records each tick while `moveTo` moves the session, within one device (the journal's rename,
 * then the rewrite) and across devices (the copy fallback, then the rewrite). Meanwhile processes running
 * `test/fixtures/disk-load-worker.ts` write and flush 8 MiB over and over, so every metadata operation of the move
 * waits for a busy journal. Two loads: `light`, one such process on each filesystem the move touches; and `storm`,
 * two on each filesystem the container offers (os.tmpdir() and the disk root), whatever the move touches.
 *
 * The publish lock's own steps (its OS gate's acquire, its lock file's create and removal, the rename or link it
 * guards, and the gate's release) run on the loop by design: a synchronous publisher of the same journal waits for
 * that lock by spinning, so an await under the lock would starve it. That segment is timed on its own and reported.
 *
 * Every synchronous `node:fs` call, every `fs.promises.copyFile`, every flush through a file handle and every call of
 * the native `FileLock` (the gate) made during the move is put on a timeline. Each move row fails when a gap between
 * ticks that holds one of the move's own calls (any call outside a publish lock segment), less the time a lock held
 * inside it, reaches {@link GAP_BOUND_MS}. A gap with no such call is not the move's: it is printed with the container's
 * CPU throttling and the loop thread's CPU and wait time inside it, not asserted.
 *
 * Every gap over 30 ms is printed (`PROBE {json}` lines) with the calls inside it, and the synchronous calls are summed
 * by call site.
 */
import { afterAll, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as natives from "@oh-my-pi/pi-natives";
import { FileLock } from "@oh-my-pi/pi-natives";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

const MB = 1_000_000;
const SIZE = 50 * MB;
const REPS = 3;
const PERIOD_MS = 10;
const BLOCK_MS = 3 * PERIOD_MS;
/**
 * The longest loop gap a move may cause: 100 ms, six times the largest idle-control gap seen in this harness (16.5
 * ms). It is under half the smallest gap a 50 MB move made on an idle disk while it flushed and unlinked on the loop
 * (221.7 ms), and the control row checks that it sits above the idle loop and below an injected 150 ms block.
 */
const GAP_BOUND_MS = 100;
const ENTRY_TEXT_BYTES = 64 * 1024;
const LOAD_WORKER = path.join(import.meta.dir, "..", "fixtures", "disk-load-worker.ts");

function emit(record: Record<string, unknown>): void {
	console.log(`PROBE ${JSON.stringify(record)}`);
}

/** The mount (type and point) that holds `p`, from /proc/self/mountinfo: the longest mount point that prefixes it. */
function mountOf(p: string): { type: string; point: string } {
	let best = { type: "UNKNOWN", point: "" };
	try {
		const real = fs.realpathSync(p);
		for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
			const [left, right] = line.split(" - ");
			if (!left || !right) continue;
			const point = left.split(" ")[4]!;
			const type = right.split(" ")[0]!;
			const under = real === point || real.startsWith(point.endsWith("/") ? point : `${point}/`);
			if (under && point.length >= best.point.length) best = { type, point };
		}
	} catch (error) {
		best = { type: `UNKNOWN (${(error as Error).message})`, point: "" };
	}
	return best;
}

function freeBytes(dir: string): number | undefined {
	try {
		const s = fs.statfsSync(dir);
		return Number(s.bavail) * Number(s.bsize);
	} catch {
		return undefined;
	}
}

type Span = { name: string; start: number; end: number; args: string; site?: string };
type LoopMeasure = {
	ticks: number[];
	/** The container's CPU throttling counters read at each tick (NaN when unreadable). */
	throttledUsec: number[];
	nrThrottled: number[];
	/** The loop thread's own scheduler counters read at each tick (NaN when unreadable). */
	thread: ThreadCounters[];
	t0: number;
	t1: number;
	wall0: number;
	wall1: number;
};

/** Read before any spy is installed, so reading the counters at each tick never lands on the timeline. */
const readCounters = fs.readFileSync.bind(fs) as (file: string, encoding: "utf8") => string;
/** The container's cgroup CPU statistics (v2, else v1), if this container exposes them. */
const CPU_STAT = ["/sys/fs/cgroup/cpu.stat", "/sys/fs/cgroup/cpu,cpuacct/cpu.stat", "/sys/fs/cgroup/cpu/cpu.stat"].find(
	file => {
		try {
			return /^nr_throttled \d+$/m.test(readCounters(file, "utf8"));
		} catch {
			return false;
		}
	},
);

/**
 * The loop thread's scheduler counters so far: time on a CPU and time runnable but waiting for one (schedstat), and
 * its major page faults (stat). Read on the loop thread, so `/proc/thread-self` is that thread.
 */
type ThreadCounters = { cpuNs: number; waitNs: number; majflt: number };
function threadCounters(): ThreadCounters {
	try {
		const [cpuNs, waitNs] = readCounters("/proc/thread-self/schedstat", "utf8").trim().split(" ").map(Number);
		// Fields after the command name, which ends at the last ")": state is field 3, majflt field 12.
		const stat = readCounters("/proc/thread-self/stat", "utf8");
		const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { cpuNs: cpuNs!, waitNs: waitNs!, majflt: Number(rest[9]) };
	} catch {
		return { cpuNs: Number.NaN, waitNs: Number.NaN, majflt: Number.NaN };
	}
}

/** CPU throttling of this container so far: periods throttled and time throttled, or undefined when unreadable. */
function throttling(): { nr: number; usec: number } | undefined {
	if (!CPU_STAT) return undefined;
	try {
		const text = readCounters(CPU_STAT, "utf8");
		const field = (key: string) => Number(new RegExp(`^${key} (\\d+)$`, "m").exec(text)?.[1]);
		const nr = field("nr_throttled");
		const usec = /^throttled_usec /m.test(text) ? field("throttled_usec") : field("throttled_time") / 1000;
		return Number.isFinite(nr) && Number.isFinite(usec) ? { nr, usec } : undefined;
	} catch {
		return undefined;
	}
}
type Block = { atMs: number; gapMs: number; calls: { name: string; ms: number; args: string }[]; callMs: number };

const fsTable = fs as unknown as Record<string, (...args: unknown[]) => unknown>;

/**
 * The native module's exports and its `FileLock` as loaded. `FileLock.tryAcquire` and `FileLock.isHeld` can be neither
 * reassigned nor redefined, so {@link withTimeline} replaces the module's `FileLock` export for the move (each
 * importer's binding follows) and puts these back after.
 */
const NATIVE_EXPORTS = { ...natives };
const NativeFileLock = FileLock;

function shortArgs(args: unknown[], roots: string[]): string {
	return args
		.filter(a => typeof a === "string" || a instanceof URL || Buffer.isBuffer(a))
		.map(a => {
			let s = a.toString();
			for (const [i, root] of roots.entries()) s = s.split(root).join(`<${i}>`);
			return s.length > 90 ? `${s.slice(0, 40)}...${s.slice(-40)}` : s;
		})
		.join(" -> ");
}

/** The innermost frame under `src/` that made a call: the function and file:line, for the inventory. */
function callSite(): string | undefined {
	const frames = new Error().stack?.split("\n") ?? [];
	const frame = frames.find(f => f.includes(`${path.sep}src${path.sep}`) && !f.includes(`${path.sep}test${path.sep}`));
	if (!frame) return undefined;
	const match = /at (?:(.+?) )?\(?(?:.*[/\\])?([^/\\]+:\d+):\d+\)?$/.exec(frame.trim());
	return match ? `${match[1] ?? "<anonymous>"} ${match[2]}` : frame.trim();
}

/**
 * Put every sync `node:fs` call, `fs.promises.copyFile`, handle flush and native `FileLock` call on `spans` while
 * `run` runs; restore after. The publish lock's OS gate is a native lock the `node:fs` spies cannot see: a gate that
 * cannot be timed leaves the lock segments unknown, so it throws.
 */
async function withTimeline<T>(roots: string[], run: () => Promise<T>): Promise<{ result: T; spans: Span[] }> {
	const spans: Span[] = [];
	const spies: { mockRestore(): void }[] = [];
	try {
		for (const name of Object.keys(fs)) {
			if (!name.endsWith("Sync")) continue;
			const original = fsTable[name];
			if (typeof original !== "function") continue;
			try {
				const bound = original.bind(fs);
				spies.push(
					spyOn(fsTable, name).mockImplementation((...args: unknown[]) => {
						const start = performance.now();
						try {
							return bound(...args);
						} finally {
							const end = performance.now();
							spans.push({ name, start, end, args: shortArgs(args, roots), site: callSite() });
						}
					}),
				);
			} catch {
				// Not spy-able: left untimed.
			}
		}
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		spies.push(
			spyOn(fs.promises, "copyFile").mockImplementation(async (a, b, m) => {
				const start = performance.now();
				try {
					return await copyFile(a, b, m);
				} finally {
					spans.push({ name: "promises.copyFile", start, end: performance.now(), args: shortArgs([a, b], roots) });
				}
			}),
		);
		const open = fs.promises.open.bind(fs.promises);
		spies.push(
			spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
				const handle = await open(file, flags, mode);
				const sync = handle.sync.bind(handle);
				handle.sync = async () => {
					const start = performance.now();
					try {
						return await sync();
					} finally {
						spans.push({ name: "handle.sync", start, end: performance.now(), args: shortArgs([file], roots) });
					}
				};
				return handle;
			}),
		);
		const timedCall = <A extends unknown[], R>(name: string, call: (this: unknown, ...args: A) => R) =>
			function (this: unknown, ...args: A): R {
				const start = performance.now();
				try {
					return call.apply(this, args);
				} finally {
					spans.push({ name, start, end: performance.now(), args: shortArgs(args, roots), site: callSite() });
				}
			};
		const TimedFileLock = {
			tryAcquire: timedCall("FileLock.tryAcquire", (p: string) => NativeFileLock.tryAcquire(p)),
			isHeld: timedCall("FileLock.isHeld", (p: string) => NativeFileLock.isHeld(p)),
		};
		mock.module("@oh-my-pi/pi-natives", () => ({ ...NATIVE_EXPORTS, FileLock: TimedFileLock }));
		spies.push({ mockRestore: () => void mock.module("@oh-my-pi/pi-natives", () => NATIVE_EXPORTS) });
		const release = NativeFileLock.prototype.release;
		NativeFileLock.prototype.release = timedCall("FileLock.release", release);
		spies.push({ mockRestore: () => void (NativeFileLock.prototype.release = release) });
		// This file's own binding follows the replacement exactly as session-storage.ts's does.
		if ((FileLock as unknown) !== TimedFileLock || NativeFileLock.prototype.release === release) {
			throw new Error("UNKNOWN: FileLock, the publish lock's OS gate, cannot be timed");
		}
		return { result: await run(), spans };
	} finally {
		for (const spy of spies.reverse()) spy.mockRestore();
	}
}

/** Run `work` with a 10 ms ticker and return the ticks. Real timers on purpose. */
async function measureLoop(work: () => Promise<void>): Promise<LoopMeasure> {
	const ticks: number[] = [];
	const throttledUsec: number[] = [];
	const nrThrottled: number[] = [];
	const thread: ThreadCounters[] = [];
	const timer = setInterval(() => {
		ticks.push(performance.now());
		const counters = throttling();
		throttledUsec.push(counters?.usec ?? Number.NaN);
		nrThrottled.push(counters?.nr ?? Number.NaN);
		thread.push(threadCounters());
	}, PERIOD_MS);
	try {
		await Bun.sleep(5 * PERIOD_MS);
		const wall0 = Date.now();
		const t0 = performance.now();
		await work();
		const t1 = performance.now();
		const wall1 = Date.now();
		await Bun.sleep(5 * PERIOD_MS);
		return { ticks, throttledUsec, nrThrottled, thread, t0, t1, wall0, wall1 };
	} finally {
		clearInterval(timer);
	}
}

/** The tick gaps that overlap [t0, t1]; the first starts at the last tick before t0, the last ends after t1. */
function gapsOf(m: LoopMeasure): { a: number; b: number; i: number }[] {
	const gaps: { a: number; b: number; i: number }[] = [];
	for (let i = 1; i < m.ticks.length; i++) {
		const a = m.ticks[i - 1]!;
		const b = m.ticks[i]!;
		if (b < m.t0 || a > m.t1) continue;
		gaps.push({ a, b, i });
	}
	return gaps;
}

/** Gaps this long are printed with what ran in them, whatever the bound. */
const ATTRIBUTE_MS = 30;

type GapRecord = {
	startEpoch: number;
	endEpoch: number;
	atMs: number;
	ms: number;
	besideLockMs: number;
	/** The move's own calls inside the gap ({@link moverSpans}). */
	mover: { name: string; ms: number; site: string }[];
	throttledMs: number;
	nrThrottled: number;
	onCpuMs: number;
	waitingMs: number;
	majflt: number;
};

/**
 * Every gap: its wall-clock start and end (epoch ms, to line up with logs written outside this process), the time a
 * publish lock held inside it, the move's own calls inside it, how much the container was CPU-throttled between its two
 * ticks, and where the loop thread spent it: on a CPU, runnable but waiting for one, or neither (blocked in the kernel
 * or asleep).
 */
function gapRecords(m: LoopMeasure, spans: Span[], segments: Segment[]): GapRecord[] {
	const mine = moverSpans(spans, segments);
	return gapsOf(m).map(g => {
		const lockMs = segments.reduce((sum, s) => sum + Math.max(0, Math.min(s.end, g.b) - Math.max(s.start, g.a)), 0);
		const before = m.thread[g.i - 1]!;
		const after = m.thread[g.i]!;
		return {
			startEpoch: +(performance.timeOrigin + g.a).toFixed(1),
			endEpoch: +(performance.timeOrigin + g.b).toFixed(1),
			atMs: +(g.a - m.t0).toFixed(1),
			ms: +(g.b - g.a).toFixed(1),
			besideLockMs: +(g.b - g.a - lockMs).toFixed(1),
			mover: mine
				.filter(s => s.end > g.a && s.start < g.b)
				.map(s => ({ name: s.name, ms: +(s.end - s.start).toFixed(1), site: s.site ?? "<no src frame>" })),
			throttledMs: +((m.throttledUsec[g.i]! - m.throttledUsec[g.i - 1]!) / 1000).toFixed(1),
			nrThrottled: m.nrThrottled[g.i]! - m.nrThrottled[g.i - 1]!,
			onCpuMs: +((after.cpuNs - before.cpuNs) / 1e6).toFixed(1),
			waitingMs: +((after.waitNs - before.waitNs) / 1e6).toFixed(1),
			majflt: after.majflt - before.majflt,
		};
	});
}

function blocksOf(m: LoopMeasure, spans: Span[]): Block[] {
	return gapsOf(m)
		.filter(g => g.b - g.a > BLOCK_MS)
		.map(g => {
			const inside = spans.filter(s => s.end > g.a && s.start < g.b);
			const calls = inside
				.filter(s => s.end - s.start >= 1 || s.name === "promises.copyFile" || s.name === "handle.sync")
				.map(s => ({ name: s.name, ms: +(s.end - s.start).toFixed(1), args: s.args, site: s.site }));
			const callMs = inside
				.filter(s => s.name !== "promises.copyFile" && s.name !== "handle.sync")
				.reduce((sum, s) => sum + Math.min(s.end, g.b) - Math.max(s.start, g.a), 0);
			return { atMs: +(g.a - m.t0).toFixed(1), gapMs: +(g.b - g.a).toFixed(1), calls, callMs: +callMs.toFixed(1) };
		});
}

/** The synchronous calls of a move summed by name and call site, longest first. */
function syncInventory(spans: Span[]): { call: string; count: number; totalMs: number; maxMs: number }[] {
	const byCall = new Map<string, { count: number; totalMs: number; maxMs: number }>();
	for (const s of spans) {
		if (!s.name.endsWith("Sync")) continue;
		const call = `${s.name} ${s.site ?? "<no src frame>"}`;
		const ms = s.end - s.start;
		const entry = byCall.get(call) ?? { count: 0, totalMs: 0, maxMs: 0 };
		entry.count++;
		entry.totalMs += ms;
		entry.maxMs = Math.max(entry.maxMs, ms);
		byCall.set(call, entry);
	}
	return [...byCall.entries()]
		.map(([call, e]) => ({ call, count: e.count, totalMs: +e.totalMs.toFixed(1), maxMs: +e.maxMs.toFixed(1) }))
		.sort((a, b) => b.maxMs - a.maxMs)
		.slice(0, 25);
}

type Segment = { start: number; end: number };

/**
 * The publish lock's segments, each one synchronous run on the loop: from the first call that acquires its OS gate
 * (the native lock on `.<session>.jsonl.lock.os`, taken before the lock file) to the gate's release after the lock
 * file's removal. A wait for another holder of the gate or the lock file counts.
 */
function lockSegments(spans: Span[]): Segment[] {
	const acquiring = (s: Span) => s.name.startsWith("FileLock.") && (s.site ?? "").includes("#acquireOsPublishLock");
	// The gate's holder releases it in #withPublishLock (or #withAppendLock); a failed attempt is released while acquiring.
	const releasing = (s: Span) =>
		s.name === "FileLock.release" && /#withPublishLock|#withAppendLock/.test(s.site ?? "");
	const segments: Segment[] = [];
	let gateFrom: number | undefined;
	let open: number | undefined;
	let removed = false;
	for (const s of [...spans].sort((a, b) => a.start - b.start)) {
		const site = s.site ?? "";
		if (acquiring(s)) {
			if (open === undefined) gateFrom ??= s.start;
		} else if (releasing(s)) {
			if (open !== undefined && removed) {
				segments.push({ start: open, end: s.end });
				open = undefined;
				removed = false;
			}
			if (open === undefined) gateFrom = undefined;
		} else if (open === undefined && s.name === "openSync" && site.includes("#tryCreatePublishLock")) {
			if (gateFrom === undefined)
				throw new Error("UNKNOWN: a publish lock file was created with no OS gate seen first");
			open = gateFrom;
		} else if (open !== undefined && s.name === "unlinkSync" && site.includes("#releasePublishLock")) {
			removed = true;
		}
	}
	if (open !== undefined) throw new Error("UNKNOWN: a publish lock was taken and its OS gate never seen released");
	return segments;
}

/** Each gap less the time a publish lock held inside it. */
function gapsBesideLock(gaps: { a: number; b: number }[], segments: Segment[]): number[] {
	return gaps.map(
		g => g.b - g.a - segments.reduce((sum, s) => sum + Math.max(0, Math.min(s.end, g.b) - Math.max(s.start, g.a)), 0),
	);
}

/**
 * The move's own work: every timed call that no publish lock segment holds. A lock's own calls are left out because
 * the time a lock holds is measured on its own and taken off each gap: it is the rewrite at the destination, which
 * every publish does, not the move blocking the loop.
 */
function moverSpans(spans: Span[], segments: Segment[]): Span[] {
	return spans.filter(s => !segments.some(seg => s.start >= seg.start && s.end <= seg.end));
}

type DiskLoad = { cycles: { start: number; end: number; dir: string }[]; stop(): Promise<void> };

/**
 * Start `perDevice` disk-load workers, each in a fresh directory, under each root (one root per device), and resolve
 * once every worker has finished its first write-and-flush cycle, so the load is running when the caller measures.
 */
async function startDiskLoad(roots: string[], perDevice: number): Promise<DiskLoad> {
	const devices = new Map<number, string>();
	for (const root of roots) devices.set(fs.statSync(root).dev, root);
	const cycles: DiskLoad["cycles"] = [];
	const workerRoots = [...devices.values()].flatMap(root => Array.from({ length: perDevice }, () => root));
	const workers = await Promise.all(
		workerRoots.map(async root => {
			const dir = await fsp.mkdtemp(path.join(root, "omp-disk-load-"));
			// The loads are other processes: their own garbage collection is not this loop's, so they do not log it.
			const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("BUN_JSC_")));
			const child = Bun.spawn([process.execPath, LOAD_WORKER, dir], {
				env,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
			});
			const firstCycle = Promise.withResolvers<void>();
			const reading = (async () => {
				const decoder = new TextDecoder();
				let pending = "";
				for await (const chunk of child.stdout) {
					pending += decoder.decode(chunk, { stream: true });
					let newline = pending.indexOf("\n");
					while (newline >= 0) {
						const line = pending.slice(0, newline);
						pending = pending.slice(newline + 1);
						const [kind, start, end] = line.split(" ");
						if (kind === "cycle") {
							cycles.push({ start: Number(start), end: Number(end), dir: root });
							firstCycle.resolve();
						}
						newline = pending.indexOf("\n");
					}
				}
				firstCycle.reject(new Error(`disk-load worker in ${root} exited before its first cycle`));
			})();
			return { child, dir, reading, firstCycle: firstCycle.promise };
		}),
	);
	const stop = async () => {
		for (const worker of workers) worker.child.stdin.end();
		await Promise.all(
			workers.map(async worker => {
				const timer = setTimeout(() => worker.child.kill(), 10_000);
				await worker.child.exited;
				clearTimeout(timer);
				await worker.reading;
				await fsp.rm(worker.dir, { recursive: true, force: true });
			}),
		);
	};
	try {
		await Promise.all(workers.map(worker => worker.firstCycle));
	} catch (error) {
		await stop();
		throw error;
	}
	return { cycles, stop };
}

/** A session in `sessionDir` whose file holds at least `bytes`, made of 64 KiB user turns and short assistant turns. */
async function buildSession(cwd: string, sessionDir: string, bytes: number): Promise<SessionManager> {
	const session = SessionManager.create(cwd, sessionDir);
	const chunk = "x".repeat(ENTRY_TEXT_BYTES - 64);
	let n = 0;
	for (;;) {
		const file = session.getSessionFile()!;
		const have = fs.existsSync(file) ? fs.statSync(file).size : 0;
		const batch = Math.max(1, Math.ceil((bytes - have) / ENTRY_TEXT_BYTES));
		for (let i = 0; i < batch; i++, n++) {
			session.appendMessage({ role: "user", content: `${n} ${chunk}`, timestamp: n });
			session.appendMessage(makeAssistantMessage());
		}
		await session.flush();
		if (fs.statSync(session.getSessionFile()!).size >= bytes) return session;
	}
}

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

afterAll(() => {
	closeSessionIndex();
	if (originalAgentDir) setAgentDir(originalAgentDir);
	else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
});

const tmp = os.tmpdir();
/** A writable directory on disk (not tmpfs) on another filesystem than os.tmpdir(), if the container has one. */
const diskRoot = ["/scratch/tmp", "/var/tmp", os.homedir()].find(c => {
	try {
		if (fs.statSync(c).dev === fs.statSync(tmp).dev) return false;
		if (mountOf(c).type.startsWith("tmpfs")) return false;
		fs.rmdirSync(fs.mkdtempSync(path.join(c, "omp-move-gap-")));
		return true;
	} catch {
		return false;
	}
});
type Scenario = { name: string; src: string | undefined; dst: string | undefined; crossDevice: boolean };
const scenarios: Scenario[] = [
	{ name: "same-device tmpdir", src: tmp, dst: tmp, crossDevice: false },
	{ name: "same-device disk", src: diskRoot, dst: diskRoot, crossDevice: false },
	{ name: "cross-device tmpdir -> disk", src: tmp, dst: diskRoot, crossDevice: true },
	{ name: "cross-device disk -> tmpdir", src: diskRoot, dst: tmp, crossDevice: true },
];

type Load = { name: string; roots: (sc: Scenario) => (string | undefined)[]; perDevice: number };
const loads: Load[] = [
	{ name: "light", roots: sc => [sc.src, sc.dst], perDevice: 1 },
	{ name: "storm", roots: () => [tmp, diskRoot], perDevice: 2 },
];

describe("moveTo keeps the event loop running on a busy disk", () => {
	it("environment", () => {
		const where = (p: string | undefined) =>
			p ? { path: p, mount: mountOf(p), dirDev: fs.statSync(p).dev, free: freeBytes(p) } : null;
		emit({
			kind: "env",
			bun: Bun.version,
			tmp: where(tmp),
			disk: where(diskRoot),
			cpus: os.cpus().length,
			bound: GAP_BOUND_MS,
		});
	});

	it("control: the instrument sees an idle loop as about one period and a 150 ms block as at least 150 ms", async () => {
		const idle = await measureLoop(() => Bun.sleep(1000));
		const blocked = await measureLoop(async () => {
			await Bun.sleep(100);
			const until = performance.now() + 150;
			while (performance.now() < until) {
				// busy: the loop is blocked
			}
			await Bun.sleep(100);
		});
		const longest = (m: LoopMeasure) => Math.max(...gapsOf(m).map(g => g.b - g.a));
		emit({
			kind: "control",
			idle: { longestGapMs: +longest(idle).toFixed(1), ticks: gapsOf(idle).length },
			blocked: { longestGapMs: +longest(blocked).toFixed(1), ticks: gapsOf(blocked).length },
		});
		expect(gapsOf(idle).length).toBeGreaterThan(50);
		expect(longest(idle)).toBeLessThan(BLOCK_MS);
		expect(longest(blocked)).toBeGreaterThanOrEqual(150);
		// The bound sits above the idle loop and below the injected block, so the move rows can both pass and fail.
		expect(longest(idle)).toBeLessThan(GAP_BOUND_MS);
		expect(longest(blocked)).toBeGreaterThanOrEqual(GAP_BOUND_MS);
	});

	for (const load of loads) {
		it(`control: the ${load.name} load alone, with no move, keeps the loop under the bound`, async () => {
			const roots = load.roots({ name: "all", src: tmp, dst: diskRoot, crossDevice: true });
			if (roots.some(r => r === undefined)) throw new Error(`UNKNOWN: no directory for the ${load.name} load`);
			const running = await startDiskLoad(roots as string[], load.perDevice);
			let loop: LoopMeasure;
			try {
				loop = await measureLoop(() => Bun.sleep(1000));
			} finally {
				await running.stop();
			}
			const overlapping = running.cycles.filter(c => c.end >= loop.wall0 && c.start <= loop.wall1).length;
			const longestGapMs = +Math.max(...gapsOf(loop).map(g => g.b - g.a)).toFixed(1);
			emit({
				kind: "load-control",
				load: load.name,
				perDevice: load.perDevice,
				longestGapMs,
				loadCycles: overlapping,
				gaps: gapRecords(loop, [], []).filter(g => g.ms >= ATTRIBUTE_MS),
			});
			if (overlapping === 0) throw new Error(`UNKNOWN: no ${load.name} load cycle ran in its control`);
			// A load that blocks this loop by itself would make every move row below read the load, not the move.
			expect(longestGapMs).toBeLessThan(GAP_BOUND_MS);
		});

		for (const sc of scenarios) {
			it(`${sc.name}, 50 MB, ${load.name} load: every loop gap holding a call of the move, beside the publish lock, under the bound`, async () => {
				if (!sc.src || !sc.dst) {
					emit({ kind: "move", scenario: sc.name, status: "UNKNOWN: no such directory in this container" });
					throw new Error(`UNKNOWN: no directory for ${sc.name}`);
				}
				const loadRoots = load.roots(sc);
				if (loadRoots.some(r => r === undefined))
					throw new Error(`UNKNOWN: no directory for the ${load.name} load`);
				const free = freeBytes(sc.dst);
				if (free !== undefined && free < 2.5 * SIZE) {
					emit({ kind: "move", scenario: sc.name, status: `UNKNOWN: ${free} bytes free in ${sc.dst}` });
					throw new Error(`UNKNOWN: ${sc.dst} has ${free} bytes free, under 2.5x ${SIZE}`);
				}
				const withMoverMs: number[] = [];
				const noCallMs: number[] = [];
				const lockMs: number[] = [];
				for (let rep = 0; rep < REPS; rep++) {
					const agentDir = await fsp.mkdtemp(path.join(sc.src, "omp-move-gap-"));
					const destination = await fsp.mkdtemp(path.join(sc.dst, "omp-move-gap-dest-"));
					setAgentDir(agentDir);
					const cwdA = path.join(agentDir, "cwd-a");
					const cwdB = path.join(agentDir, "cwd-b");
					fs.mkdirSync(cwdA, { recursive: true });
					fs.mkdirSync(cwdB, { recursive: true });
					let session: SessionManager | undefined;
					let running: DiskLoad | undefined;
					try {
						session = await buildSession(cwdA, path.join(agentDir, "sessions"), SIZE);
						const from = session.getSessionFile()!;
						const bytes = fs.statSync(from).size;
						const crossed = fs.statSync(path.dirname(from)).dev !== fs.statSync(destination).dev;
						expect(crossed).toBe(sc.crossDevice);
						running = await startDiskLoad(loadRoots as string[], load.perDevice);
						const { result: loop, spans } = await withTimeline([agentDir, destination], () =>
							measureLoop(() => session!.moveTo(cwdB, destination)),
						);
						await running.stop();
						// Cycles that were writing or flushing while the move ran: without one, the disk was not busy.
						const overlapping = running.cycles.filter(c => c.end >= loop.wall0 && c.start <= loop.wall1).length;
						running = undefined;
						const moved = session.getSessionFile()!;
						expect(path.dirname(moved)).toBe(destination);
						expect(fs.existsSync(from)).toBe(false);
						expect(fs.statSync(moved).size).toBeGreaterThan(bytes * 0.9);
						// A synchronous copy counts too, so a move that blocks the loop with one is read as a long gap
						// below, not as a move that copied nothing.
						const copies = spans.filter(
							s => (s.name === "promises.copyFile" || s.name === "copyFileSync") && s.args.startsWith("<0>"),
						).length;
						if (sc.crossDevice) expect(copies).toBeGreaterThanOrEqual(1);
						else expect(copies).toBe(0);
						const gaps = gapsOf(loop);
						const segments = lockSegments(spans);
						const records = gapRecords(loop, spans, segments);
						const longestOf = (list: GapRecord[]) =>
							list.length ? +Math.max(...list.map(g => g.besideLockMs)).toFixed(1) : undefined;
						const longestWithMoverMs = longestOf(records.filter(g => g.mover.length > 0));
						const longestNoCallMs = longestOf(records.filter(g => g.mover.length === 0));
						const segmentMs = segments.map(s => +(s.end - s.start).toFixed(1));
						const timed = (name: string) =>
							spans.filter(s => s.name === name).map(s => ({ ms: +(s.end - s.start).toFixed(1), args: s.args }));
						emit({
							kind: "move",
							load: load.name,
							scenario: sc.name,
							srcMount: mountOf(from),
							dstMount: mountOf(destination),
							bytes,
							rep,
							crossed,
							copies,
							longestGapMs: +Math.max(...gaps.map(g => g.b - g.a)).toFixed(1),
							longestBesideLockMs: +Math.max(...gapsBesideLock(gaps, segments)).toFixed(1),
							longestWithMoverMs,
							// Information, not a claim about this move: the loop stopped with no call of the move inside.
							longestNoCallMs,
							lockSegmentsMs: segmentMs,
							loadCycles: overlapping,
							wallMs: +(loop.t1 - loop.t0).toFixed(1),
							ticks: gaps.length,
							fsyncSync: timed("fsyncSync"),
							renameSync: timed("renameSync"),
							linkSync: timed("linkSync"),
							unlinkSync: timed("unlinkSync"),
							handleSync: timed("handle.sync"),
							gate: timed("FileLock.tryAcquire"),
							blocks: blocksOf(loop, spans),
							gaps: records.filter(g => g.ms >= ATTRIBUTE_MS),
							syncCalls: syncInventory(spans),
						});
						if (overlapping === 0) {
							throw new Error(`UNKNOWN: no ${load.name} load cycle ran during the ${sc.name} move, rep ${rep}`);
						}
						// Every move publishes under the lock at least once (the rewrite at the destination).
						if (segments.length === 0) {
							throw new Error(`UNKNOWN: no publish lock seen in the ${sc.name} move, rep ${rep}`);
						}
						// A move with no call of its own inside any gap leaves the claim below nothing to read.
						if (longestWithMoverMs === undefined) {
							throw new Error(`UNKNOWN: no gap of the ${sc.name} move, rep ${rep}, holds a call of the move`);
						}
						withMoverMs.push(longestWithMoverMs);
						if (longestNoCallMs !== undefined) noCallMs.push(longestNoCallMs);
						lockMs.push(...segmentMs);
					} finally {
						await running?.stop();
						await session?.close();
						closeSessionIndex();
						await fsp.rm(destination, { recursive: true, force: true });
						await fsp.rm(agentDir, { recursive: true, force: true });
					}
				}
				emit({
					kind: "row",
					load: load.name,
					scenario: sc.name,
					bound: GAP_BOUND_MS,
					longestWithMover: withMoverMs,
					longestNoCall: noCallMs,
					lockSegmentMaxMs: Math.max(...lockMs),
				});
				// What the move decides: a gap holding one of its own calls, less the time a publish lock held in it.
				// A gap with no call of the move inside it is printed above and not asserted: it reads the container.
				expect(Math.max(...withMoverMs)).toBeLessThan(GAP_BOUND_MS);
			}, 900_000);
		}
	}
});
