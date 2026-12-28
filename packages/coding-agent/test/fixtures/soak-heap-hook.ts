/**
 * Preload (`bun --preload`) for the omp CLI process of test/task/soak-heap.test.ts. It serves the process's own
 * memory readings on a loopback port (written to `$OMP_TEST_SOAK_HOOK_DIR/port`):
 *
 * - `GET /heap?gc=1`: the smallest heap of forced full collections over 1.5 s, the `heapStats()` object type
 *   counts, RSS, resident memory by mapping class (/proc/self/smaps), glibc's own totals (`malloc_info`), threads
 *   and open descriptors, and the subagent registry's statuses. `gc=0` reads the same without a collection.
 * - `GET /snapshot?file=...`: writes a heap snapshot after collections.
 * - `GET /trim`: the pressure readout: classes before, after collections and `Bun.shrink()`, and after
 *   `malloc_trim(0)`, so memory an allocator only caches shows as returned.
 *
 * With `OMP_TEST_SOAK_LEAK_BYTES=n` it plants a known leak: every model request (`fetch` of `.../v1/messages`)
 * keeps a fresh filled array of n bytes in a module-level array, the control that a reading must see.
 */
import { type HeapStats, heapStats } from "bun:jsc";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";

const dir = process.env.OMP_TEST_SOAK_HOOK_DIR;
if (!dir) throw new Error("soak-heap-hook: OMP_TEST_SOAK_HOOK_DIR is not set");
const LEAK_BYTES = Number(process.env.OMP_TEST_SOAK_LEAK_BYTES ?? 0);
const MIN_WINDOW_MS = 1_500;

/**
 * The planted leak. Empty unless {@link LEAK_BYTES} is set. Filled byte arrays, not strings: `padEnd` and `repeat`
 * build ropes that share their fill, so a "16 KiB" string can keep under 1 KiB.
 */
const planted: Uint8Array[] = [];
if (LEAK_BYTES > 0) {
	const realFetch = globalThis.fetch;
	const leakyFetch = (input: string | URL | Request, init?: RequestInit) => {
		const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (new URL(href, "http://x").pathname.endsWith("/v1/messages")) {
			planted.push(new Uint8Array(LEAK_BYTES).fill((planted.length % 255) + 1));
		}
		return realFetch(input, init);
	};
	globalThis.fetch = Object.assign(leakyFetch, realFetch) as typeof fetch;
}

interface MapClass {
	count: number;
	size: number;
	rss: number;
	anon: number;
}

const GIB = 1024 * 1024 * 1024;
const HIGH = 0x7f00_0000_0000;

/** The classes the field readings of INFRA-10195 used, so a soak's numbers compare with a live process's. */
function classOf(start: number, size: number, perms: string, name: string): string {
	if (name === "[heap]") return "brk";
	if (name.startsWith("[")) return "special";
	if (name) return "file";
	if (perms.includes("x")) return "jit_rwx";
	if (size === GIB && start < HIGH) return "gib_low";
	if (size === 4 * GIB) return "res_4g";
	return start < HIGH ? "anon_low" : "anon_7f";
}

function mappingClasses(): Record<string, MapClass> {
	const out: Record<string, MapClass> = {};
	let current: MapClass | undefined;
	for (const line of readFileSync("/proc/self/smaps", "utf8").split("\n")) {
		const head = /^([0-9a-f]+)-([0-9a-f]+) (\S+) \S+ \S+ \d+\s*(.*)$/.exec(line);
		if (head) {
			const start = Number.parseInt(head[1]!, 16);
			const size = Number.parseInt(head[2]!, 16) - start;
			const cls = classOf(start, size, head[3]!, head[4]!.trim());
			current = out[cls] ??= { count: 0, size: 0, rss: 0, anon: 0 };
			current.count++;
			current.size += size;
			continue;
		}
		const field = /^(Rss|Anonymous):\s+(\d+) kB$/.exec(line);
		if (field && current) {
			if (field[1] === "Rss") current.rss += Number(field[2]) * 1024;
			else current.anon += Number(field[2]) * 1024;
		}
	}
	return out;
}

function statusKb(key: string): number | null {
	const match = new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(readFileSync("/proc/self/status", "utf8"));
	return match ? Number(match[1]) * 1024 : null;
}

type Libc = {
	trim(): number;
	info(): string;
};

function openLibc(): Libc | null {
	try {
		const lib = dlopen("libc.so.6", {
			malloc_trim: { args: [FFIType.u64], returns: FFIType.i32 },
			malloc_info: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
			fopen: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
			fclose: { args: [FFIType.ptr], returns: FFIType.i32 },
		});
		const file = path.join(dir!, `malloc-info-${process.pid}.xml`);
		const fileName = Buffer.from(`${file}\0`);
		const mode = Buffer.from("w\0");
		return {
			trim: () => lib.symbols.malloc_trim(0),
			info: () => {
				const handle = lib.symbols.fopen(ptr(fileName), ptr(mode));
				if (!handle) return "";
				lib.symbols.malloc_info(0, handle);
				lib.symbols.fclose(handle);
				const text = readFileSync(file, "utf8");
				rmSync(file, { force: true });
				return text;
			},
		};
	} catch {
		return null;
	}
}

const libc = openLibc();

/** glibc's totals and each arena's memory from the system; null when glibc is not reachable. */
function glibc(): Record<string, unknown> | null {
	if (!libc) return null;
	const xml = libc.info();
	if (!xml) return null;
	const tail = xml.slice(xml.lastIndexOf("</heap>"));
	const total = (type: string) =>
		Number(new RegExp(`<total type="${type}" count="\\d+" size="(\\d+)"`).exec(tail)?.[1] ?? NaN);
	const system = Number(/<system type="current" size="(\d+)"/.exec(tail)?.[1] ?? NaN);
	const arenas = [...xml.matchAll(/<heap nr="(\d+)">[\s\S]*?<system type="current" size="(\d+)"\/>/g)].map(m => ({
		nr: Number(m[1]),
		system: Number(m[2]),
	}));
	const fast = total("fast");
	const rest = total("rest");
	return { system, free: fast + rest, inUse: system - fast - rest, mmap: total("mmap"), arenas };
}

function threads(): Record<string, number> {
	const out: Record<string, number> = {};
	for (const id of readdirSync("/proc/self/task")) {
		let comm = "?";
		try {
			comm = readFileSync(`/proc/self/task/${id}/comm`, "utf8").trim().replace(/\d+$/, "#");
		} catch {}
		out[comm] = (out[comm] ?? 0) + 1;
	}
	return out;
}

async function collect(rounds = 4): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		await Bun.sleep(0);
		Bun.gc(true);
	}
}

async function smallestHeap(): Promise<HeapStats> {
	let best: HeapStats | undefined;
	const deadline = Date.now() + MIN_WINDOW_MS;
	for (;;) {
		await collect();
		const stats = heapStats();
		if (!best || stats.heapSize < best.heapSize) best = stats;
		if (Date.now() >= deadline) return best;
		await Bun.sleep(100);
	}
}

async function subagentStatuses(): Promise<Record<string, number>> {
	// Imported at the first reading, not statically: a preload's static import would load the registry, and all it
	// imports, before the CLI's entry. The path is the file main.ts imports, so the instance is the CLI's own.
	const { AgentRegistry } = await import(path.join(import.meta.dir, "../../src/registry/agent-registry.ts"));
	const statuses: Record<string, number> = {};
	for (const ref of AgentRegistry.global().list()) {
		if (ref.kind !== "sub") continue;
		statuses[ref.status] = (statuses[ref.status] ?? 0) + 1;
	}
	return statuses;
}

async function reading(gc: boolean): Promise<Record<string, unknown>> {
	const statuses = await subagentStatuses();
	const started = Date.now();
	const stats = gc ? await smallestHeap() : heapStats();
	return {
		at: Date.now(),
		gc,
		gcMs: Date.now() - started,
		heapSize: stats.heapSize,
		heapCapacity: stats.heapCapacity,
		extraMemorySize: stats.extraMemorySize,
		objectCount: stats.objectCount,
		objectTypeCounts: gc ? stats.objectTypeCounts : undefined,
		rss: process.memoryUsage().rss,
		rssAnon: statusKb("RssAnon"),
		rssFile: statusKb("RssFile"),
		classes: mappingClasses(),
		glibc: glibc(),
		threads: threads(),
		fds: readdirSync("/proc/self/fd").length,
		planted: planted.length,
		statuses,
	};
}

async function trim(): Promise<Record<string, unknown>> {
	const before = { classes: mappingClasses(), rssAnon: statusKb("RssAnon"), glibc: glibc() };
	await collect();
	if ("shrink" in Bun && typeof Bun.shrink === "function") Bun.shrink();
	await Bun.sleep(2_000);
	const afterGc = { classes: mappingClasses(), rssAnon: statusKb("RssAnon"), heapSize: heapStats().heapSize };
	const trimmed = libc?.trim() ?? null;
	const afterTrim = { classes: mappingClasses(), rssAnon: statusKb("RssAnon"), glibc: glibc(), trimmed };
	return { before, afterGc, afterTrim };
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 0,
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/heap") return Response.json(await reading(url.searchParams.get("gc") !== "0"));
		if (url.pathname === "/trim") return Response.json(await trim());
		if (url.pathname === "/snapshot") {
			const file = url.searchParams.get("file");
			if (!file) return new Response("no file", { status: 400 });
			await collect();
			const started = Date.now();
			await Bun.write(file, JSON.stringify(Bun.generateHeapSnapshot()));
			return Response.json({ file, ms: Date.now() - started });
		}
		return new Response("not found", { status: 404 });
	},
});
await Bun.write(path.join(dir, "port"), String(server.port));
