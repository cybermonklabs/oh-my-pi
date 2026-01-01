/**
 * Child process for test/task/base-memory.test.ts, started through test/fixtures/base-memory-entry.ts. One root
 * `AgentSession` with the `task` tool, its model the test's Anthropic Messages stub (`argv[3]`, a models.yml), runs one
 * prompt per batch (`argv[4]`, sizes such as `20,20`); the stub answers each prompt with one batched task call of that
 * many subagents. Every subagent runs its turn as a background job (async execution is on, as by default), finishes,
 * and parks through the idle TTL `argv[5]` (the lifecycle's own timer, as in production).
 *
 * After each batch, once every subagent so far is finished, no job runs and no delivery is queued, it waits for them
 * to park (at most {@link PARK_WAIT_MS} past the idle TTL) and for the settled job rows to be evicted. Then it reads
 * the JS heap after forced collections, recording when every job row it saw live, and every object such a row owns,
 * had become unreachable (see {@link observeRow} and {@link settledHeap}), then `RssAnon` after a full trim of the
 * native heap with a witness that the trim ran (see test/fixtures/native-trim-witness.ts), and that memory split by
 * holder (`phases.reading<N>`, see {@link memorySplit}). The same is read once before the first batch (`startup`).
 * Prints one JSON line with every reading.
 *
 * What a failing row needs to name a holder: a 1 s timeline of each batch; an early heap snapshot analysis (see
 * {@link baseMemoryAnalysis}) at the first sample of a batch that has seen a job row of its own, has every row gone and
 * every subagent parked, and counts more AbortControllers than startup; a snapshot analysis at a reading that still
 * holds an evicted row or whose extra memory holds a batch, and at the last reading.
 *
 * No snapshot comes before the first trimmed reading unless that reading already holds an evicted row. A snapshot's
 * own allocations stay in the allocator's arena (the one `anon 1024M` mapping), where the trim cannot return them: runs
 * whose early snapshot came in the first batch held 7 to 13 MB more there at the first reading than runs of the same
 * commit without one.
 */
import { heapStats } from "bun:jsc";
import { readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AsyncJob } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { JobTextSource } from "@oh-my-pi/pi-coding-agent/job-widgets/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { rssAnon, type TrimResult, trimmedReading } from "./native-trim-witness";

const [root, modelsPath, batchesArg, ttlArg] = process.argv.slice(2);
const batches = (batchesArg ?? "").split(",").map(Number);
const idleTtlMs = Number(ttlArg);
if (
	!root ||
	!modelsPath ||
	batches.length < 1 ||
	!batches.every(size => Number.isInteger(size) && size > 0) ||
	!(idleTtlMs > 0)
) {
	throw new Error("usage: base-memory-probe.ts <root> <models.yml> <batch sizes, a,b,...> <idle TTL ms>");
}
/** In every prompt of the parent and in nothing a subagent sees; the stub tells the parent's requests by it. */
const PARENT_MARK = "BASE-MEMORY-PARENT";
/** How long one batch may take to run and finish. */
const BATCH_DEADLINE_MS = 600_000;
/** How long past the idle TTL a reading waits for every subagent to park before it reads anyway. */
const PARK_WAIT_MS = 60_000;
/** How long a reading waits for the settled job rows to be evicted (30 s after their result was consumed). */
const JOB_EVICTION_DEADLINE_MS = 90_000;
/** Shortest time each reading polls for the heap to stop falling; see {@link settledHeap}. */
const SETTLE_MS = 2_000;
/** How long past {@link SETTLE_MS} a reading waits for every observed subagent session to be collected. */
const RELEASE_DEADLINE_MS = 15_000;
/**
 * Extra memory above which a reading gets a snapshot analysis: a reading that holds a batch of finished subagents
 * reads 15.8 MB or more, one that holds none 7.8 to 8.4 MB.
 */
const SNAPSHOT_EXTRA = 12_000_000;

interface HeapReading {
	/** Subagents started so far, all finished when the reading is taken. */
	subagents: number;
	/** The smallest `heapStats().heapSize` over the settle window. */
	heapSize: number;
	/** `heapStats().extraMemorySize`: memory the heap's cells own outside it, the text of large strings among it. */
	extraMemorySize: number;
	objectCount: number;
	/** `process.memoryUsage()` at the same time: heapUsed (JSC) and the whole process's resident set. */
	heapUsed: number;
	rss: number;
	Map: number;
	Function: number;
	Promise: number;
	AbortSignal: number;
	/** Every object type count of `heapStats()` at the reading. */
	typeCounts: Record<string, number>;
	/** Subagent sessions observed while live that had not been collected at the reading. */
	liveSubagentSessions: number;
	/** Background job rows the job manager still held at the reading. */
	jobRows: number;
	/**
	 * Milliseconds from the end of the eviction wait to the first forced collection after which every job row seen
	 * live, and every object such a row owns (see {@link observeRow}), has been collected; null when one had not been
	 * at the reading. A row the job manager has evicted and nothing else holds is collected in the first collections; a
	 * holder of the row or of what it owns keeps it past them, even one that lets go seconds later.
	 */
	rowsClearedMs: number | null;
	/** Rows and owned objects seen live that had not been collected at the reading, and their labels. */
	liveJobRows: number;
	liveRowIds: string[];
	/** The labels still uncollected at the first check {@link SETTLE_MS} into the reading: what a holder kept. */
	liveRowIdsAtSettle: string[];
	/** Job rows first seen since the previous reading; 0 means this reading's liveness check covers no row (UNKNOWN). */
	rowsSeen: number;
	/** Of those, rows the manager's listings hide (rows backing a foreground tool call), seen when registered. */
	foregroundRowsSeen: number;
	/**
	 * Jobs that settled since the previous reading, counted by the manager's own settle listener: each had a row, so
	 * more of them than {@link rowsSeen} means rows the census never saw (UNKNOWN).
	 */
	rowsSettled: number;
	/** Rows first seen since the previous reading with no object of theirs seen: the census is blind there (UNKNOWN). */
	rowsWithoutOwned: string[];
	/** Subagents not parked at the reading. */
	unparked: number;
	/** Subagents by registry status at the reading. */
	statuses: Record<string, number>;
	/** Up to five unparked subagents: `id:status`. */
	unparkedSample: string[];
	/** `RssAnon` of /proc/self/status at the reading, in bytes; null when that file has none (UNKNOWN). */
	rssAnon: number | null;
}

/** A heap reading with the trimmed `RssAnon` after it, and a snapshot analysis when one was taken for it. */
interface TrimmedReading extends HeapReading {
	trimmed: TrimResult;
	snapshot?: Record<string, unknown>;
}

/** Each batch's 1 s samples from its prompt to its reading, and its early snapshot or why it has none. */
interface Timeline {
	batch: number;
	samples: string[];
	early?: Record<string, unknown>;
}

/**
 * Anonymous resident memory by mapping, from /proc/self/smaps: the 10 largest groups, each named by its mapping name
 * (or "anon") and its size class (the mapping's size rounded up to a power of two MiB), with the total. The allocator's
 * arena is the one `anon 1024M` mapping.
 */
function smapsSummary(): { total: number; groups: string[] } {
	let text = "";
	try {
		text = readFileSync("/proc/self/smaps", "utf8");
	} catch {
		return { total: -1, groups: ["UNKNOWN: /proc/self/smaps unreadable"] };
	}
	const groups = new Map<string, { count: number; anon: number }>();
	let total = 0;
	let key = "";
	for (const line of text.split("\n")) {
		const head = /^([0-9a-f]+)-([0-9a-f]+) \S+ \S+ \S+ \S+\s*(.*)$/.exec(line);
		if (head) {
			const size = (parseInt(head[2]!, 16) - parseInt(head[1]!, 16)) / 1048576;
			const bucket = size < 1 ? "<1M" : `${2 ** Math.ceil(Math.log2(size))}M`;
			key = `${head[3] || "anon"} ${bucket}`;
			continue;
		}
		const anon = /^Anonymous:\s+(\d+) kB$/.exec(line);
		if (anon && Number(anon[1]) > 0) {
			const bytes = Number(anon[1]) * 1024;
			total += bytes;
			const group = groups.get(key) ?? { count: 0, anon: 0 };
			group.count++;
			group.anon += bytes;
			groups.set(key, group);
		}
	}
	return {
		total,
		groups: [...groups.entries()]
			.sort((a, b) => b[1].anon - a[1].anon)
			.slice(0, 10)
			.map(([name, group]) => `${name}: ${group.count} maps ${(group.anon / 1e6).toFixed(1)} MB`),
	};
}

/**
 * This process's threads counted by name (`/proc/self/task/<tid>/comm`), most first: a thread's stack is resident
 * anonymous memory of its own mapping.
 */
function threadsByName(): string[] {
	let tids: string[];
	try {
		tids = readdirSync("/proc/self/task");
	} catch {
		return ["UNKNOWN: /proc/self/task unreadable"];
	}
	const counts = new Map<string, number>();
	for (const tid of tids) {
		let name: string;
		try {
			name = readFileSync(`/proc/self/task/${tid}/comm`, "utf8").trim();
		} catch {
			name = "(ended while read)";
		}
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} ${count}`);
}

/**
 * `RssAnon` split by holder: the mappings, the JS heap's capacity, size and extra memory, `memoryUsage()`, and the
 * threads by name.
 */
function memorySplit(): Record<string, unknown> {
	const jsc = heapStats();
	return {
		rssAnon: rssAnon(),
		smaps: smapsSummary(),
		jsc: {
			heapSize: jsc.heapSize,
			heapCapacity: jsc.heapCapacity,
			extraMemorySize: jsc.extraMemorySize,
			objectCount: jsc.objectCount,
		},
		memoryUsage: process.memoryUsage(),
		threads: threadsByName(),
	};
}

/**
 * Reads a JSC heap snapshot and reports what holds its big cells: the largest classes, the cells of 4 KB or more
 * grouped by their path from the root, the eight largest cells with their paths, the paths of AbortSignals and Maps,
 * and for large cells no path from the root reaches, the chain from whatever holds them from outside the snapshot.
 *
 * Its control: a 2,000,000-byte string held at `globalThis.__baseMemoryControl.controlKey` (and a 2,100,000-byte one in
 * a Map at `__baseMemoryMapControl`) during the snapshot only. `control: false` means the analysis did not find the
 * control string's path, so what it reports is UNKNOWN.
 */
function baseMemoryAnalysis(): Record<string, unknown> {
	const started = performance.now();
	const control = Buffer.alloc(2_000_000, 0x61).toString("latin1");
	const mapControl = Buffer.alloc(2_100_000, 0x62).toString("latin1");
	Reflect.set(globalThis, "__baseMemoryControl", { controlKey: control });
	Reflect.set(globalThis, "__baseMemoryMapControl", new Map([["mapControlKey", mapControl]]));
	let snap: {
		type: string;
		nodes: number[];
		nodeClassNames: string[];
		edges: number[];
		edgeTypes: string[];
		edgeNames: string[];
	};
	try {
		snap = Bun.generateHeapSnapshot() as unknown as typeof snap;
	} finally {
		Reflect.deleteProperty(globalThis, "__baseMemoryControl");
		Reflect.deleteProperty(globalThis, "__baseMemoryMapControl");
	}
	// Four fields a node in an `Inspector` snapshot (id, size, class, flags), seven otherwise.
	const stride = snap.type === "Inspector" ? 4 : 7;
	const nodes = snap.nodes;
	const n = Math.floor(nodes.length / stride);
	const idToIndex = new Map<number, number>();
	for (let i = 0; i < n; i++) idToIndex.set(nodes[i * stride]!, i);
	const size = (i: number) => nodes[i * stride + 1]!;
	const cls = (i: number) => snap.nodeClassNames[nodes[i * stride + 2]!] ?? "?";
	// Edges: from id, to id, type, name or index.
	const edges = snap.edges;
	const m = Math.floor(edges.length / 4);
	const outStart = new Int32Array(n + 1);
	const eFrom = new Int32Array(m);
	const eTo = new Int32Array(m);
	for (let e = 0; e < m; e++) {
		const from = idToIndex.get(edges[e * 4]!);
		const to = idToIndex.get(edges[e * 4 + 1]!);
		eFrom[e] = from ?? -1;
		eTo[e] = to ?? -1;
		if (from !== undefined) outStart[from + 1] += 1;
	}
	for (let i = 0; i < n; i++) outStart[i + 1] += outStart[i];
	const fill = outStart.slice(0, n);
	const outEdge = new Int32Array(m);
	for (let e = 0; e < m; e++) {
		const from = eFrom[e]!;
		if (from >= 0) outEdge[fill[from]++] = e;
	}
	let root = idToIndex.get(0) ?? -1;
	if (root < 0) {
		for (let i = 0; i < n; i++) {
			if (cls(i) === "<root>") {
				root = i;
				break;
			}
		}
	}
	if (root < 0) root = 0;
	// Breadth-first from the root: each node's distance and the edge it was first reached by.
	const parentEdge = new Int32Array(n).fill(-1);
	const dist = new Int32Array(n).fill(-1);
	const queue = new Int32Array(n);
	let head = 0;
	let tail = 0;
	dist[root] = 0;
	queue[tail++] = root;
	while (head < tail) {
		const v = queue[head++]!;
		for (let k = outStart[v]!; k < outStart[v + 1]!; k++) {
			const e = outEdge[k]!;
			const w = eTo[e]!;
			if (w < 0 || dist[w]! >= 0) continue;
			dist[w] = dist[v]! + 1;
			parentEdge[w] = e;
			queue[tail++] = w;
		}
	}
	// The first retainer of each node, for nodes no path from the root reaches.
	const firstIn = new Int32Array(n).fill(-1);
	for (let e = 0; e < m; e++) {
		const to = eTo[e]!;
		if (to >= 0 && eFrom[e]! >= 0 && firstIn[to]! < 0) firstIn[to] = e;
	}
	// Every retainer of each node (CSR), for the source of a node no path from the root reaches.
	const inStart = new Int32Array(n + 1);
	for (let e = 0; e < m; e++) if (eTo[e] >= 0 && eFrom[e] >= 0) inStart[eTo[e] + 1] += 1;
	for (let i = 0; i < n; i++) inStart[i + 1] += inStart[i];
	const inFill = inStart.slice(0, n);
	const inEdge = new Int32Array(m);
	for (let e = 0; e < m; e++) if (eTo[e] >= 0 && eFrom[e] >= 0) inEdge[inFill[eTo[e]]++] = e;
	const edgeLabel = (e: number): string => {
		const type = snap.edgeTypes[edges[e * 4 + 2]!] ?? "?";
		const data = edges[e * 4 + 3]!;
		if (type === "Index") return `[${data}]`;
		if (type === "Internal") return "(i)";
		return `.${snap.edgeNames[data] ?? data}`;
	};
	/**
	 * The last `hops` steps of the path from the root to node `i`; for a node no path from the root reaches, its chain
	 * of first retainers instead, each step marked `~`, from `<unreached>`.
	 */
	const pathOf = (i: number, hops: number): string => {
		const parts: string[] = [];
		let v = i;
		let guard = 0;
		while (v !== root && parentEdge[v]! >= 0 && guard++ < 200) {
			const e = parentEdge[v]!;
			parts.push(`${cls(eFrom[e]!)}${edgeLabel(e)}`);
			v = eFrom[e]!;
		}
		if (v !== root) {
			const seenNodes = new Set<number>([v]);
			let u = v;
			let steps = 0;
			while (firstIn[u]! >= 0 && steps++ < 30) {
				const e = firstIn[u]!;
				const from = eFrom[e]!;
				parts.push(`~${cls(from)}${edgeLabel(e)}`);
				if (seenNodes.has(from)) break;
				seenNodes.add(from);
				u = from;
			}
			parts.push("<unreached>");
		}
		const shown = parts.slice(0, hops).reverse();
		return `${parts.length > hops ? "... > " : ""}${shown.join(" > ")} > ${cls(i)}`;
	};
	/**
	 * For a node no path from the root reaches: the shortest chain to it from a node that nothing in the snapshot
	 * retains (held from outside it: a timer, a pending native call, a handle) or that the root reaches.
	 */
	const sourcePath = (target: number): string => {
		const back = new Map<number, number>([[target, -1]]);
		const pending: number[] = [target];
		let found = -1;
		for (let h = 0; h < pending.length && pending.length < 2_000_000; h++) {
			const v = pending[h]!;
			if (v !== target && (dist[v]! >= 0 || inStart[v + 1] === inStart[v])) {
				found = v;
				break;
			}
			for (let k = inStart[v]!; k < inStart[v + 1]!; k++) {
				const e = inEdge[k]!;
				const u = eFrom[e]!;
				if (back.has(u)) continue;
				back.set(u, e);
				pending.push(u);
			}
		}
		if (found < 0) return "no source found";
		const start = dist[found]! >= 0 ? `ROOT-REACHED ${pathOf(found, 6)}` : `SOURCE ${cls(found)}`;
		// From the source to the target: each node's edge toward the node it was found from.
		const chain: string[] = [];
		let u = found;
		let guard = 0;
		while (u !== target && guard++ < 200) {
			const e = back.get(u)!;
			chain.push(`${cls(u)}${edgeLabel(e)}`);
			u = eTo[e]!;
		}
		return `${start} :: ${chain.join(" > ")} > ${cls(target)}`;
	};
	const norm = (p: string) => p.replace(/\[\d+\]/g, "[]");
	let controlPath: string | null = null;
	let mapControlPath: string | null = null;
	for (let i = 0; i < n; i++) {
		if (size(i) >= 2_000_000 && size(i) < 2_050_000 && cls(i) === "string") {
			const p = pathOf(i, 40);
			if (p.includes("__baseMemoryControl")) controlPath = p;
		}
		if (size(i) >= 2_100_000 && size(i) < 2_150_000 && cls(i) === "string") mapControlPath = pathOf(i, 40);
	}
	const byClass = new Map<string, { count: number; bytes: number }>();
	const groups = new Map<string, { count: number; bytes: number }>();
	const signalGroups = new Map<string, number>();
	const mapGroups = new Map<string, number>();
	const big: number[] = [];
	let total = 0;
	for (let i = 0; i < n; i++) {
		const s = size(i);
		total += s;
		const c = cls(i);
		const entry = byClass.get(c) ?? { count: 0, bytes: 0 };
		entry.count++;
		entry.bytes += s;
		byClass.set(c, entry);
		if (s >= 4096) {
			const key = norm(pathOf(i, 6));
			const group = groups.get(key) ?? { count: 0, bytes: 0 };
			group.count++;
			group.bytes += s;
			groups.set(key, group);
			if (s >= 32_768) big.push(i);
		}
		if (c === "AbortSignal") {
			const key = norm(pathOf(i, 8));
			signalGroups.set(key, (signalGroups.get(key) ?? 0) + 1);
		}
		if (c === "Map") {
			const key = norm(pathOf(i, 6));
			mapGroups.set(key, (mapGroups.get(key) ?? 0) + 1);
		}
	}
	big.sort((a, b) => size(b) - size(a));
	const top = <T>(map: Map<string, T>, by: (v: T) => number, count: number) =>
		[...map.entries()].sort((a, b) => by(b[1]) - by(a[1])).slice(0, count);
	return {
		ms: Math.round(performance.now() - started),
		type: snap.type,
		nodes: n,
		edges: m,
		totalBytes: total,
		control: controlPath !== null,
		controlPath,
		mapControlPath,
		classes: top(byClass, v => v.bytes, 15).map(([k, v]) => `${k}: ${v.count} cells ${v.bytes} B`),
		groups4k: top(groups, v => v.bytes, 14).map(([k, v]) => `${v.bytes} B in ${v.count}: ${k}`),
		top32k: big.slice(0, 8).map(i => `${size(i)} B ${cls(i)}: ${pathOf(i, 24)}`),
		abortSignals: top(signalGroups, v => v, 6).map(([k, v]) => `${v}: ${k}`),
		unreachedSources: big
			.filter(i => dist[i]! < 0 && size(i) < 2_000_000)
			.slice(0, 3)
			.map(i => `${size(i)} B ${cls(i)}: ${sourcePath(i)}`),
		maps: top(mapGroups, v => v, 6).map(([k, v]) => `${v}: ${k}`),
	};
}

const phases: Record<string, unknown> = {
	preImport: Reflect.get(globalThis, "__baseMemoryPre") ?? null,
	postImport: { rssAnon: rssAnon(), smaps: smapsSummary() },
};

const cwd = path.join(root, "home", "work");
await fs.mkdir(cwd, { recursive: true });
const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage, modelsPath);
await modelRegistry.refresh();
const model = modelRegistry.find("stub", "stub-model");
if (!model) throw new Error(`models.yml at ${modelsPath} gave no stub/stub-model`);
const settings = Settings.isolated({
	"task.agentIdleTtlMs": idleTtlMs,
	// The SDK host has no worker entry, so subagents run on this thread either way; say so.
	"task.workerThreads": 0,
	"compaction.enabled": false,
	"retry.enabled": false,
	"providers.cacheWarming": "off",
	"todo.enabled": false,
	"todo.reminders": false,
	"advisor.enabled": false,
	"marketplace.autoUpdate": "off",
	modelRoles: { default: "stub/stub-model" },
});
const { session } = await createAgentSession({
	cwd,
	authStorage,
	modelRegistry,
	model,
	sessionManager: SessionManager.create(cwd, path.join(root, "sessions")),
	settings,
	toolNames: ["task", "read", "bash", "write"],
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	rules: [],
	enableMCP: false,
	enableLsp: false,
});
phases.postSession = { rssAnon: rssAnon(), smaps: smapsSummary() };
// As main.ts installs it: a parked subagent revives from its transcript.
AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
	createPersistedSubagentReviverFactory({ session, authStorage, modelRegistry, settings, enableLsp: false }),
	() => idleTtlMs,
);
const rootJobs = session.asyncJobManager;
if (!rootJobs) throw new Error("the root session has no async job manager");
const jobs = rootJobs;

/**
 * Liveness comes from FinalizationRegistry callbacks, not `WeakRef.deref()`: a deref that finds its target live keeps
 * it alive until the runtime next ends a synchronous job, so a reading that polled a row by deref kept a row it had
 * found live once alive itself (in four of five runs: to 3.7 s, 4.0 s, or past the whole window, with nothing in the
 * heap snapshot retaining the row). A registration holds nothing: with it, rows nothing held were collected in 99 to
 * 484 ms in 60 readings of 10 runs.
 */
let observedTokens = 0;
/** Each subagent session seen live and not yet collected, by token; each session is observed once. */
const uncollectedSessions = new Set<number>();
const sessionCollected = new FinalizationRegistry<number>(token => uncollectedSessions.delete(token));
const seen = new WeakSet<object>();

function subagentRefs(): AgentRef[] {
	return AgentRegistry.global()
		.list()
		.filter(ref => ref.kind === "sub");
}

/** Observes each live subagent session not yet observed; kept out of the callers' frames. */
function observeLiveSessions(): void {
	for (const ref of subagentRefs()) {
		if (!ref.session || seen.has(ref.session)) continue;
		seen.add(ref.session);
		const token = ++observedTokens;
		uncollectedSessions.add(token);
		sessionCollected.register(ref.session, token);
	}
	observeJobRows();
}

/**
 * Each job row seen in the job manager, and each object such a row owns, that has not been collected: its label by
 * token. A row's label is its id, an owned object's `<row id>:<source id>`. Each identity is observed once.
 *
 * The owned objects are the row's text sources (its tool-output tap, a bash job's output and pipe taps, a task's
 * re-exposed child sources): what a row holds the memory of. A census of rows alone is blind to a retained tap, which
 * outlives its row and holds its whole output: a tools tap holding 262,144 characters kept 4.2 s past its row's
 * eviction read as clear after 116 to 224 ms in two runs when only rows were registered.
 */
const uncollectedRows = new Map<number, string>();
const rowCollected = new FinalizationRegistry<number>(token => uncollectedRows.delete(token));
const rowTokens = new WeakMap<object, number>();
const seenOwned = new WeakSet<object>();
/**
 * The rows first seen since the previous reading, by token: their ids, whether the manager's listings hide them, and
 * whether any object they own was seen. What the next reading's liveness check covers, and where it is blind.
 */
const rowsSinceReading = new Map<number, { id: string; hidden: boolean; owned: boolean }>();
let settledSinceReading = 0;

/**
 * Observes `row` once, and each object it owns that is not yet observed. Once evicted, a row and everything it owns
 * must be collectable: a reading checks these during its settle window's forced collections and records when they
 * cleared (see {@link settledHeap}).
 *
 * The owned objects are re-read on every pass, not only when the row is first seen: a task row is registered before
 * its run exists, and the run's tool tap appears a moment later.
 */
function observeRow(row: AsyncJob, hidden: boolean): void {
	let token = rowTokens.get(row);
	if (token === undefined) {
		token = ++observedTokens;
		rowTokens.set(row, token);
		uncollectedRows.set(token, row.id);
		rowCollected.register(row, token);
		rowsSinceReading.set(token, { id: row.id, hidden, owned: false });
	}
	let sources: readonly JobTextSource[] = [];
	try {
		sources = row.widgetInputs?.sources() ?? [];
	} catch {
		// A source list a settled job can no longer read leaves the row's own registration in place.
	}
	const entry = rowsSinceReading.get(token);
	if (entry && sources.length > 0) entry.owned = true;
	for (const source of sources) {
		if (seenOwned.has(source)) continue;
		seenOwned.add(source);
		const owned = ++observedTokens;
		uncollectedRows.set(owned, `${row.id}:${source.id}`);
		rowCollected.register(source, owned);
	}
}

/** Observes every row the manager lists, and what each owns. */
function observeJobRows(): void {
	for (const row of jobs.getAllJobs()) observeRow(row, false);
}

// The listings hide a row that backs a foreground tool call, and the manager discards it as soon as the call returns,
// between two polls. Every bash call a subagent makes runs as one: 500 of a batch's 520 rows (20 subagents, 25 calls
// each), none of which a census of the listings saw. So every row is observed as it is registered too. The wrapper
// only observes: it passes every argument through and returns the manager's own id.
const registerRow = jobs.register.bind(jobs);
jobs.register = (...args: Parameters<typeof registerRow>): string => {
	const id = registerRow(...args);
	const row = jobs.getJob(id);
	if (row) observeRow(row, row.foreground === true);
	return id;
};
// Each settled job had a row: a count of them above the rows seen names rows the census never saw.
jobs.onJobSettled(() => {
	settledSinceReading++;
});

/** How long the census's control keeps its reference past the eviction: longer than the test's row-clear bound. */
const HOLD_MS = 4_200;
/**
 * The census's control (`OMP_BASE_MEMORY_HOLD`, `row` or `tap`): in the first batch, a reference to one task row, or
 * to that row's tools tap with its output in it, kept {@link HOLD_MS} past the row's eviction. Either must read as a
 * row not cleared within the test's bound.
 */
const holdKind = process.env.OMP_BASE_MEMORY_HOLD;
let holdTarget: object | undefined;
let holdEvidence: { kind: string; label: string; chars: number; heldForMs: number } | undefined;
function plantHold(): void {
	for (const row of jobs.getAllJobs()) {
		if (row.type !== "task") continue;
		const tap = row.widgetInputs?.sources().find(source => source.id === "tools");
		const chars = tap?.read(0).text.length ?? 0;
		if (!tap || chars === 0) continue;
		holdTarget = holdKind === "row" ? row : tap;
		const label = holdKind === "row" ? row.id : `${row.id}:${tap.id}`;
		holdEvidence = { kind: holdKind ?? "", label, chars, heldForMs: 0 };
		return;
	}
	throw new Error("UNKNOWN: no task row with a tools tap holding output to keep");
}

/**
 * Polls until `expected` subagents exist and every one is finished (idle or parked), no background job runs, no
 * delivery is queued or being delivered, and the parent is idle; observes each subagent's live session on the way.
 */
async function waitForFinished(expected: number): Promise<void> {
	const deadline = Date.now() + BATCH_DEADLINE_MS;
	for (;;) {
		observeLiveSessions();
		const subs = subagentRefs();
		if (subs.length > expected) {
			throw new Error(`${subs.length} subagents started, more than the ${expected} the prompts asked for`);
		}
		const delivery = jobs.getDeliveryState();
		if (
			subs.length === expected &&
			subs.every(ref => ref.status === "idle" || ref.status === "parked") &&
			jobs.getRunningJobs().length === 0 &&
			delivery.queued === 0 &&
			!delivery.delivering &&
			!session.isStreaming
		) {
			return;
		}
		if (Date.now() > deadline) {
			const states = subs.map(ref => `${ref.id}:${ref.status}`).join(" ");
			throw new Error(
				`batch not finished within ${BATCH_DEADLINE_MS} ms: ${subs.length}/${expected} subagents (${states}), ` +
					`${jobs.getRunningJobs().length} jobs running, ${delivery.queued} deliveries queued, streaming ${session.isStreaming}`,
			);
		}
		await Bun.sleep(20);
	}
}

/** Polls until every subagent is parked with its session let go, or `waitMs` passed. */
async function waitForPark(waitMs: number): Promise<void> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		observeLiveSessions();
		const unsettled = subagentRefs().filter(ref => ref.status !== "parked" || ref.session !== null).length;
		if (unsettled === 0 || Date.now() > deadline) return;
		await Bun.sleep(50);
	}
}

/** Polls until the job manager holds no job row, at most {@link JOB_EVICTION_DEADLINE_MS}. */
async function waitForJobEviction(): Promise<void> {
	const deadline = Date.now() + JOB_EVICTION_DEADLINE_MS;
	while (jobs.getAllJobs().length > 0 && Date.now() < deadline) await Bun.sleep(250);
}

/**
 * Polls with forced collections, each from fresh event-loop turns so FinalizationRegistry callbacks and late
 * disposal run between them, for at least {@link SETTLE_MS} and until every observed subagent session, every observed
 * job row and every object such a row owns has been collected (or {@link RELEASE_DEADLINE_MS} more passed), and keeps
 * the smallest heap seen.
 *
 * It records when the rows cleared, not only whether they had cleared by the end: a holder that lets go seconds
 * after the eviction is gone by the end of the window, and only the time says it was there.
 *
 * The counts of what it covers are of this reading alone: the rows first seen since the previous reading, and the
 * jobs that settled since then. A running total cannot fall, so a later reading that covered nothing would read the
 * same as one that covered a whole batch.
 */
async function settledHeap(subagents: number): Promise<HeapReading> {
	let heapSize = Number.POSITIVE_INFINITY;
	const start = Date.now();
	const settleDeadline = start + SETTLE_MS;
	const releaseDeadline = settleDeadline + RELEASE_DEADLINE_MS;
	let rowsClearedMs: number | null = null;
	let liveRowIdsAtSettle: string[] | null = null;
	for (;;) {
		for (let round = 0; round < 4; round++) {
			await Bun.sleep(0);
			Bun.gc(true);
		}
		heapSize = Math.min(heapSize, heapStats().heapSize);
		// One more turn, so the registries' callbacks for the last collection have run before the check.
		await Bun.sleep(0);
		const now = Date.now();
		if (rowsClearedMs === null && uncollectedRows.size === 0) rowsClearedMs = now - start;
		if (liveRowIdsAtSettle === null && now >= settleDeadline) liveRowIdsAtSettle = [...uncollectedRows.values()];
		const released = uncollectedSessions.size === 0;
		if (now >= settleDeadline && (now >= releaseDeadline || (released && rowsClearedMs !== null))) break;
		await Bun.sleep(250);
	}
	const stats = heapStats();
	const usage = process.memoryUsage();
	const subs = subagentRefs();
	const unparked = subs.filter(ref => ref.status !== "parked");
	const statuses: Record<string, number> = {};
	for (const ref of subs) statuses[ref.status] = (statuses[ref.status] ?? 0) + 1;
	return {
		rssAnon: rssAnon(),
		subagents,
		heapSize,
		extraMemorySize: stats.extraMemorySize,
		objectCount: stats.objectCount,
		heapUsed: usage.heapUsed,
		rss: usage.rss,
		Map: stats.objectTypeCounts.Map ?? 0,
		Function: stats.objectTypeCounts.Function ?? 0,
		Promise: stats.objectTypeCounts.Promise ?? 0,
		AbortSignal: stats.objectTypeCounts.AbortSignal ?? 0,
		typeCounts: { ...stats.objectTypeCounts },
		liveSubagentSessions: uncollectedSessions.size,
		jobRows: jobs.getAllJobs().length,
		rowsClearedMs,
		liveJobRows: uncollectedRows.size,
		liveRowIds: [...uncollectedRows.values()],
		liveRowIdsAtSettle: liveRowIdsAtSettle ?? [...uncollectedRows.values()],
		...coverage(),
		unparked: unparked.length,
		statuses,
		unparkedSample: unparked.slice(0, 5).map(ref => `${ref.id}:${ref.status}`),
	};
}

/** What the reading about to be returned covers, and a fresh start for the next one. */
function coverage(): Pick<HeapReading, "rowsSeen" | "foregroundRowsSeen" | "rowsSettled" | "rowsWithoutOwned"> {
	const rows = [...rowsSinceReading.values()];
	const covered = {
		rowsSeen: rows.length,
		foregroundRowsSeen: rows.filter(row => row.hidden).length,
		rowsSettled: settledSinceReading,
		rowsWithoutOwned: rows.flatMap(row => (row.owned ? [] : [row.id])),
	};
	rowsSinceReading.clear();
	settledSinceReading = 0;
	return covered;
}

const startupReading = await settledHeap(0);
const startup = { ...startupReading, trimmed: await trimmedReading() };
phases.startupTrimmed = memorySplit();
/** An early snapshot is taken only while more AbortControllers are live than this: some run may still be held. */
const baselineAbortControllers = (startupReading.typeCounts.AbortController ?? 0) + 20;
const readings: TrimmedReading[] = [];
const timelines: Timeline[] = [];
/** Each batch's wall time, from the parent's prompt to every subagent of the batch finished and the parent idle. */
const batchMs: number[] = [];
let started = 0;
for (const [batch, size] of batches.entries()) {
	const first = batch === 0;
	const timeline: Timeline = { batch: batch + 1, samples: [] };
	timelines.push(timeline);
	const t0 = performance.now();
	// The early snapshot belongs to this batch only once a job row of its own has been seen.
	const jobsBefore = new Set(jobs.getAllJobs().map(job => job.id));
	let registered = false;
	let sampling = true;
	const sampler = (async () => {
		while (sampling) {
			await Bun.sleep(1_000);
			if (!sampling) break;
			const stats = heapStats();
			const controllers = stats.objectTypeCounts.AbortController ?? 0;
			const allJobs = jobs.getAllJobs();
			const rows = allJobs.length;
			if (!registered && allJobs.some(job => !jobsBefore.has(job.id))) registered = true;
			const subs = subagentRefs();
			const parked = subs.filter(ref => ref.status === "parked").length;
			timeline.samples.push(
				`${Math.round((performance.now() - t0) / 1000)}s ac=${controllers} x=${(stats.extraMemorySize / 1e6).toFixed(1)} rows=${rows} parked=${parked}/${subs.length}`,
			);
			if (
				!first &&
				!timeline.early &&
				registered &&
				rows === 0 &&
				subs.length > 0 &&
				parked === subs.length &&
				controllers > baselineAbortControllers
			) {
				timeline.early = {
					at: `${Math.round((performance.now() - t0) / 1000)}s`,
					ac: controllers,
					...baseMemoryAnalysis(),
				};
			}
		}
	})();
	started += size;
	const batchStart = performance.now();
	await session.prompt(`${PARENT_MARK} set ${batch + 1}: start the subagents of this set.`);
	await waitForFinished(started);
	await session.waitForIdle();
	batchMs.push(Math.round(performance.now() - batchStart));
	await waitForPark(idleTtlMs + PARK_WAIT_MS);
	if (first && holdKind) plantHold();
	await waitForJobEviction();
	if (first && holdKind) {
		const evicted = performance.now();
		setTimeout(() => {
			if (!holdTarget || !holdEvidence) throw new Error("UNKNOWN: the control lost its reference");
			holdEvidence.heldForMs = Math.round(performance.now() - evicted);
			holdTarget = undefined;
		}, HOLD_MS).unref();
	}
	const reading = await settledHeap(started);
	sampling = false;
	await sampler;
	timeline.early ??= first
		? { skipped: "no early snapshot in the first batch: it would move the first trimmed reading" }
		: {
				unknown: registered
					? "UNKNOWN: no sample had every row of the batch gone, every subagent parked and extra AbortControllers live"
					: "UNKNOWN: no sample saw a job row of this batch",
			};
	const held = reading.extraMemorySize > SNAPSHOT_EXTRA;
	// At once when a later reading holds a batch, or any reading holds an evicted row, since such a hold may end
	// within seconds; for the first reading holding no row only after its trimmed reading and split, which a snapshot
	// would move (by 7 to 13 MB, under the test's loose bound on the first reading).
	const heldSnapshot = (held && !first) || reading.liveJobRows > 0 ? baseMemoryAnalysis() : undefined;
	const trimmed = await trimmedReading();
	phases[`reading${batch + 1}`] = memorySplit();
	const snapshot = heldSnapshot ?? (held || batch === batches.length - 1 ? baseMemoryAnalysis() : undefined);
	readings.push({ ...reading, trimmed, ...(snapshot ? { snapshot } : {}) });
}

await AgentLifecycleManager.global().dispose();
await session.dispose();
authStorage.close();

process.stdout.write(
	`${JSON.stringify({ batches, idleTtlMs, readings, batchMs, startup, phases, timelines, hold: holdEvidence })}\n`,
);
