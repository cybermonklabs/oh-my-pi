import type { Profiler } from "node:inspector";
import { isAbsolute, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";
import { tryStartCpuSampling } from "@oh-my-pi/pi-utils/cpu-sampling";
import type { CpuSamplingSession } from "@oh-my-pi/pi-utils/cpu-sampling";
import { logger } from "@oh-my-pi/pi-utils";

const LOOKBACK_MS = 60_000;
const CAPTURE_MS = 20_000;
const REST_MS = 10 * 60_000;
const GAP_SAMPLE_MS = 300;
const SAMPLE_INTERVAL_US = 10_000;
const FRAME_LIMIT = 12;
const CHAIN_DEPTH = 6;

interface Gap {
	start: number;
	end: number;
	long: boolean;
}

interface Frame {
	functionName: string;
	bundle?: string;
	file?: string;
	native?: true;
	line?: number;
	column?: number;
}

interface FrameReport {
	status: "ok" | "no-samples" | "unavailable";
	durationMs: number;
	stopMs?: number;
	blockedMs: number;
	sampleCount: number;
	gapSampleCount: number;
	expectedGapSamples: number;
	unmappedSampleCount: number;
	topLeafFrames: { frame: Frame; count: number }[];
	topCallerChains: { frames: Frame[]; count: number }[];
}

interface Capture {
	sampler: CpuSamplingSession;
	deadline: number;
	gaps: Gap[];
	timer?: ReturnType<typeof setTimeout>;
	stopping: boolean;
}

interface Options {
	now?: () => number;
	startSampling?: () => Promise<CpuSamplingSession> | undefined;
	report?: (fields: FrameReport) => void;
}

const FUNCTION_NAME = /^(?:async |get |set )?[a-zA-Z_$#][a-zA-Z0-9_$#.]{0,119}$/;
const ENGINE_NAME = /^\([a-zA-Z][a-zA-Z0-9_ -]{0,119}\)$/;
const UNMAPPED_FRAME: Frame = { functionName: "(unmapped)" };

function shortFile(url: string): string | undefined {
	try {
		// Bun may encode the extension loader's reload query as part of a file URL's path.
		const decoded = url.startsWith("file://") ? fileURLToPath(url) : url;
		const path = decoded.split("?", 1)[0]!;
		if (!isAbsolute(path) || path.startsWith("/$bunfs/")) return;
		const tail = path.split(sep).filter(Boolean).slice(-2);
		if (!tail.length || tail.some(part => part === "." || part === ".." || /\p{Cc}/u.test(part))) return;
		return tail.join("/");
	} catch {
		return undefined;
	}
}

function frameOf({ functionName, url, lineNumber, columnNumber }: Profiler.ProfileNode["callFrame"]): Frame {
	const plain = FUNCTION_NAME.test(functionName);
	if (!url) return plain || ENGINE_NAME.test(functionName) ? { functionName, native: true } : UNMAPPED_FRAME;
	if (!plain) return UNMAPPED_FRAME;
	const bundle = /^(?:file:\/\/)?\/\$bunfs\/root\/([a-zA-Z0-9_./-]+)$/.exec(url)?.[1];
	const position = bundle && !bundle.split("/").includes("..") ? { bundle } : { file: shortFile(url) };
	if (!position.bundle && !position.file) return UNMAPPED_FRAME;
	return {
		functionName,
		...position,
		...(lineNumber >= 0 ? { line: lineNumber + 1 } : {}),
		...(columnNumber >= 0 ? { column: columnNumber + 1 } : {}),
	};
}

function gapSamples(
	profile: Profiler.Profile,
	start: number,
	end: number,
	gaps: readonly Gap[],
	framesById: ReadonlyMap<number, Frame>,
) {
	const counts = new Map<number, number>();
	let sampleCount = 0;
	let gapSampleCount = 0;
	let unmappedSampleCount = 0;
	let at = start;
	let gapIndex = 0;
	const longGaps = gaps.filter(gap => gap.long);
	const samples = profile.samples ?? [];
	const deltas = profile.timeDeltas ?? [];
	for (let i = 0; i < samples.length; i++) {
		const dt = deltas[i];
		if (dt === undefined || !Number.isFinite(dt) || dt < 0) break;
		at += dt / 1000;
		if (at >= end) break;
		sampleCount++;
		const id = samples[i]!;
		if ((framesById.get(id) ?? UNMAPPED_FRAME) === UNMAPPED_FRAME) unmappedSampleCount++;
		while (gapIndex < longGaps.length && longGaps[gapIndex]!.end <= at) gapIndex++;
		const gap = longGaps[gapIndex];
		if (gap && gap.start <= at) {
			gapSampleCount++;
			counts.set(id, (counts.get(id) ?? 0) + 1);
		}
	}
	return { sampleCount, gapSampleCount, unmappedSampleCount, counts };
}

function recordCount<T>(counts: Map<string, T & { count: number }>, key: string, item: T, count: number): void {
	const prior = counts.get(key);
	if (prior) prior.count += count;
	else counts.set(key, { ...item, count });
}

function topFrames(nodes: Profiler.ProfileNode[], counts: Map<number, number>, framesById: ReadonlyMap<number, Frame>) {
	const parents = new Map<number, number>();
	for (const node of nodes) for (const child of node.children ?? []) parents.set(child, node.id);
	const leaves = new Map<string, FrameReport["topLeafFrames"][number]>();
	const chains = new Map<string, FrameReport["topCallerChains"][number]>();
	for (const [id, count] of counts) {
		const frames: Frame[] = [];
		for (let cursor: number | undefined = id; cursor !== undefined && frames.length < CHAIN_DEPTH;) {
			frames.push(framesById.get(cursor) ?? UNMAPPED_FRAME);
			cursor = parents.get(cursor);
		}
		const frame = frames[0];
		if (!frame) continue;
		recordCount(leaves, JSON.stringify(frame), { frame }, count);
		recordCount(chains, JSON.stringify(frames), { frames }, count);
	}
	return {
		topLeafFrames: [...leaves.values()].sort((a, b) => b.count - a.count).slice(0, FRAME_LIMIT),
		topCallerChains: [...chains.values()].sort((a, b) => b.count - a.count).slice(0, FRAME_LIMIT),
	};
}

export class LoopBlockedFrames {
	readonly #now: () => number;
	readonly #start: () => Promise<CpuSamplingSession> | undefined;
	readonly #report: (fields: FrameReport) => void;
	readonly #recent: Gap[] = [];
	#blockedMs = 0;
	#seenSince: number | undefined;
	#lastSeen = -Infinity;
	#nextProbe: { deadline: number; threshold: number } | undefined;
	#nextStart = -Infinity;
	#starting = false;
	#generation = 0;
	#capture: Capture | undefined;

	constructor(options: Options = {}) {
		this.#now = options.now ?? (() => performance.now());
		this.#start = options.startSampling ?? (() => tryStartCpuSampling(SAMPLE_INTERVAL_US));
		this.#report = options.report ?? (fields => logger.info("ui.loop-blocked-frames", { ...fields }));
	}

	observe(deadline: number, observed: number, nextDeadline: number, threshold: number): void {
		this.#seenSince ??= deadline;
		const start = Math.max(deadline, this.#lastSeen);
		this.#lastSeen = observed;
		this.#nextProbe = { deadline: nextDeadline, threshold };
		const capture = this.#capture;
		const blocked = observed - deadline;
		if (blocked > threshold && start < observed) {
			const gap = { start, end: observed, long: blocked >= GAP_SAMPLE_MS };
			this.#recent.push(gap);
			this.#blockedMs += observed - start;
			if (capture && !capture.stopping) capture.gaps.push(gap);
		}
		const cutoff = observed - LOOKBACK_MS;
		let oldest = this.#recent[0];
		while (oldest && oldest.end <= cutoff) {
			this.#recent.shift();
			this.#blockedMs -= oldest.end - oldest.start;
			oldest = this.#recent[0];
		}
		if (capture) {
			if (observed >= capture.deadline) this.#stop(capture);
			return;
		}
		if (this.#starting || observed < this.#nextStart || cutoff < this.#seenSince || !oldest) return;
		if (this.#blockedMs - Math.max(0, cutoff - oldest.start) <= LOOKBACK_MS / 2) return;
		try {
			const pending = this.#start();
			if (pending) {
				this.#starting = true;
				void this.#begin(pending, this.#generation);
			}
		} catch {
			this.#unavailable();
		}
	}

	reset(): void {
		if (this.#capture) this.#stop(this.#capture);
		this.#generation++;
		this.#recent.length = 0;
		this.#blockedMs = 0;
		this.#seenSince = undefined;
		this.#lastSeen = -Infinity;
		this.#nextProbe = undefined;
	}

	async #begin(pending: Promise<CpuSamplingSession>, generation: number): Promise<void> {
		try {
			const sampler = await pending;
			const capture: Capture = {
				sampler,
				deadline: sampler.startedAt + CAPTURE_MS,
				gaps: this.#recent.filter(gap => gap.end > sampler.startedAt),
				stopping: false,
			};
			this.#capture = capture;
			if (generation !== this.#generation) this.#stop(capture);
			else this.#armStop(capture);
		} catch {
			if (this.#capture) this.#stop(this.#capture);
			else this.#unavailable();
		} finally {
			this.#starting = false;
		}
	}

	#armStop(capture: Capture): void {
		if (capture.stopping) return;
		const remaining = capture.deadline - this.#now();
		if (remaining <= 0) this.#stop(capture);
		else {
			capture.timer = setTimeout(() => this.#armStop(capture), Math.ceil(remaining));
			capture.timer.unref();
		}
	}

	#stop(capture: Capture): void {
		if (capture.stopping) return;
		capture.stopping = true;
		clearTimeout(capture.timer);
		// If the stop timer won the race with the watchdog's overdue probe, include
		// the open end of that gap. The summary clips it to the sampling window.
		const probe = this.#nextProbe;
		const observed = this.#now();
		if (probe && observed - probe.deadline > probe.threshold) {
			capture.gaps.push({ start: probe.deadline, end: observed, long: observed - probe.deadline >= GAP_SAMPLE_MS });
		}
		void this.#finish(capture);
	}

	async #finish(capture: Capture): Promise<void> {
		try {
			const { profile, elapsedMs, stopMs } = await capture.sampler.stop();
			const start = capture.sampler.startedAt;
			const end = Math.min(capture.deadline, start + elapsedMs);
			const framesById = new Map(profile.nodes.map(node => [node.id, frameOf(node.callFrame)]));
			const { sampleCount, gapSampleCount, unmappedSampleCount, counts } = gapSamples(
				profile,
				start,
				end,
				capture.gaps,
				framesById,
			);
			let blockedMs = 0;
			let longGapMs = 0;
			for (const gap of capture.gaps) {
				const overlap = Math.max(0, Math.min(end, gap.end) - Math.max(start, gap.start));
				blockedMs += overlap;
				if (gap.long) longGapMs += overlap;
			}
			this.#emit({
				status: sampleCount > 0 ? "ok" : "no-samples",
				durationMs: Math.round(elapsedMs),
				stopMs: Math.round(stopMs),
				blockedMs: Math.round(blockedMs),
				sampleCount,
				gapSampleCount,
				expectedGapSamples: Math.round((longGapMs * 1_000) / SAMPLE_INTERVAL_US),
				unmappedSampleCount,
				...topFrames(profile.nodes, counts, framesById),
			});
		} catch {
			this.#unavailable();
		} finally {
			this.#capture = undefined;
			this.#nextStart = this.#now() + REST_MS;
		}
	}

	#unavailable(): void {
		this.#nextStart = this.#now() + REST_MS;
		this.#emit({
			status: "unavailable",
			durationMs: 0,
			blockedMs: 0,
			sampleCount: 0,
			gapSampleCount: 0,
			expectedGapSamples: 0,
			unmappedSampleCount: 0,
			topLeafFrames: [],
			topCallerChains: [],
		});
	}

	#emit(fields: FrameReport): void {
		try {
			this.#report(fields);
		} catch {
			// Diagnostics are best effort, including when a log sink throws.
		}
	}
}

export const mainThreadBlockedFrames = isMainThread ? new LoopBlockedFrames() : undefined;
