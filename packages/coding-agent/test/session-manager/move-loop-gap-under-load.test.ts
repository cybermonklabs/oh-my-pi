/**
 * A 50 MB session move keeps the event loop running while the disk is busy.
 *
 * A 10 ms `setInterval` records each tick while `moveTo` moves the session, within one device (the journal's rename,
 * then the rewrite) and across devices (the copy fallback, then the rewrite). Meanwhile processes running
 * `test/fixtures/disk-load-worker.ts` write and flush 8 MiB over and over, so every metadata operation of the move
 * waits for a busy journal. Two loads: `light`, one such process on each filesystem the move touches; and `storm`,
 * two on each filesystem the container offers (os.tmpdir() and the disk root), whatever the move touches.
 *
 * The publish lock's own steps (its lock file's create and removal, and the rename or link it guards) run on the
 * loop by design: a synchronous publisher of the same journal waits for that lock by spinning, so an await under the
 * lock would starve it. That segment is timed on its own and reported. Every gap between ticks, less the time the
 * lock held inside it, is the loop's block from everything else plus up to one timer period; each move row fails when
 * one reaches {@link GAP_BOUND_MS}.
 *
 * Every synchronous `node:fs` call, every `fs.promises.copyFile` and every flush through a file handle made during the
 * move is put on a timeline, so a gap over 30 ms is printed (`PROBE {json}` lines) with the calls inside it, and the
 * synchronous calls are summed by call site.
 */
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
type LoopMeasure = { ticks: number[]; t0: number; t1: number; wall0: number; wall1: number };
type Block = { atMs: number; gapMs: number; calls: { name: string; ms: number; args: string }[]; callMs: number };

const fsTable = fs as unknown as Record<string, (...args: unknown[]) => unknown>;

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

/** Put every sync `node:fs` call, `fs.promises.copyFile` and handle flush on `spans` while `run` runs; restore after. */
async function withTimeline<T>(roots: string[], run: () => Promise<T>): Promise<{ result: T; spans: Span[] }> {
	const spans: Span[] = [];
	const spies: { mockRestore(): void }[] = [];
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
	try {
		return { result: await run(), spans };
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

/** Run `work` with a 10 ms ticker and return the ticks. Real timers on purpose. */
async function measureLoop(work: () => Promise<void>): Promise<LoopMeasure> {
	const ticks: number[] = [];
	const timer = setInterval(() => ticks.push(performance.now()), PERIOD_MS);
	try {
		await Bun.sleep(5 * PERIOD_MS);
		const wall0 = Date.now();
		const t0 = performance.now();
		await work();
		const t1 = performance.now();
		const wall1 = Date.now();
		await Bun.sleep(5 * PERIOD_MS);
		return { ticks, t0, t1, wall0, wall1 };
	} finally {
		clearInterval(timer);
	}
}

/** The tick gaps that overlap [t0, t1]; the first starts at the last tick before t0, the last ends after t1. */
function gapsOf(m: LoopMeasure): { a: number; b: number }[] {
	const gaps: { a: number; b: number }[] = [];
	for (let i = 1; i < m.ticks.length; i++) {
		const a = m.ticks[i - 1]!;
		const b = m.ticks[i]!;
		if (b < m.t0 || a > m.t1) continue;
		gaps.push({ a, b });
	}
	return gaps;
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

/**
 * The publish lock's segments: each from the create of its lock file (the first attempt, so a wait for it counts) to
 * the lock file's removal. A segment is one synchronous run on the loop.
 */
function lockSegments(spans: Span[]): { start: number; end: number }[] {
	const segments: { start: number; end: number }[] = [];
	let open: number | undefined;
	for (const s of [...spans].sort((a, b) => a.start - b.start)) {
		const site = s.site ?? "";
		if (open === undefined && s.name === "openSync" && site.includes("#tryCreatePublishLock")) open = s.start;
		else if (open !== undefined && s.name === "unlinkSync" && site.includes("#releasePublishLock")) {
			segments.push({ start: open, end: s.end });
			open = undefined;
		}
	}
	if (open !== undefined) throw new Error("UNKNOWN: a publish lock was taken and never seen released");
	return segments;
}

/** Each gap less the time a publish lock held inside it. */
function gapsBesideLock(gaps: { a: number; b: number }[], segments: { start: number; end: number }[]): number[] {
	return gaps.map(
		g => g.b - g.a - segments.reduce((sum, s) => sum + Math.max(0, Math.min(s.end, g.b) - Math.max(s.start, g.a)), 0),
	);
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
			const child = Bun.spawn([process.execPath, LOAD_WORKER, dir], {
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
			});
			if (overlapping === 0) throw new Error(`UNKNOWN: no ${load.name} load cycle ran in its control`);
			// A load that blocks this loop by itself would make every move row below read the load, not the move.
			expect(longestGapMs).toBeLessThan(GAP_BOUND_MS);
		});

		for (const sc of scenarios) {
			it(`${sc.name}, 50 MB, ${load.name} load: every loop gap beside the publish lock under the bound`, async () => {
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
				const besideLock: number[] = [];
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
						const copies = spans.filter(s => s.name === "promises.copyFile" && s.args.startsWith("<0>")).length;
						if (sc.crossDevice) expect(copies).toBeGreaterThanOrEqual(1);
						else expect(copies).toBe(0);
						const gaps = gapsOf(loop);
						const segments = lockSegments(spans);
						const longestGapMs = +Math.max(...gaps.map(g => g.b - g.a)).toFixed(1);
						const longestBesideLockMs = +Math.max(...gapsBesideLock(gaps, segments)).toFixed(1);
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
							longestGapMs,
							longestBesideLockMs,
							lockSegmentsMs: segmentMs,
							loadCycles: overlapping,
							wallMs: +(loop.t1 - loop.t0).toFixed(1),
							ticks: gaps.length,
							fsyncSync: timed("fsyncSync"),
							renameSync: timed("renameSync"),
							linkSync: timed("linkSync"),
							unlinkSync: timed("unlinkSync"),
							handleSync: timed("handle.sync"),
							blocks: blocksOf(loop, spans),
							syncCalls: syncInventory(spans),
						});
						if (overlapping === 0) {
							throw new Error(`UNKNOWN: no ${load.name} load cycle ran during the ${sc.name} move, rep ${rep}`);
						}
						// Every move publishes under the lock at least once (the rewrite at the destination).
						if (segments.length === 0) {
							throw new Error(`UNKNOWN: no publish lock seen in the ${sc.name} move, rep ${rep}`);
						}
						besideLock.push(longestBesideLockMs);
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
					longestBesideLock: besideLock,
					lockSegmentMaxMs: Math.max(...lockMs),
				});
				expect(Math.max(...besideLock)).toBeLessThan(GAP_BOUND_MS);
			}, 900_000);
		}
	}
});
