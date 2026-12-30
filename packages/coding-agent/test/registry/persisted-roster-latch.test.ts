import { afterEach, describe, expect, it, onTestFinished, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	type SessionStorage,
	sessionJournalLiveness,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

/** Latch-cache bound enforced by `ensurePersistedRoster` (see MAX_PERSISTED_ROSTER_LATCHES). */
const MAX_PERSISTED_ROSTER_LATCHES = 32;

const header = (id: string, extra: object = {}) =>
	JSON.stringify({
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id,
		timestamp: "2026-08-25T10:00:00.000Z",
		cwd: "/tmp",
		...extra,
	});
const INIT = JSON.stringify({
	type: "session_init",
	id: "si",
	parentId: null,
	timestamp: "2026-08-25T10:00:01.000Z",
	systemPrompt: "review",
	task: "review the diff",
	tools: ["read"],
});
/** A complete, parkable subagent transcript. */
const transcript = (id = "worker") => `${header(id)}\n${INIT}\n`;
/** One oversized first record: a capped metadata read still streams many chunks. */
const SLOW = `${header("slow", { pad: "x".repeat(8 * 1024 * 1024) })}\n`;
/** A slow transcript that still registers: the oversized record is followed by a `session_init`. */
const SLOW_WITH_INIT = `${header("slow")}\n${header("pad", { pad: "x".repeat(8 * 1024 * 1024) })}\n${INIT}\n`;

/** Count injected storage faults and gated descriptor reads while `active()` holds. */
function spyOnStat(
	file: string,
	fault: { code?: string; gate?: Promise<void>; active?: () => boolean },
): { fired: number; reads: number } {
	const reached = { fired: 0, reads: 0 };
	if (fault.code) {
		const stat = FileSessionStorage.prototype.statSync;
		vi.spyOn(FileSessionStorage.prototype, "statSync").mockImplementation(function (
			this: FileSessionStorage,
			target,
		) {
			if (target === file && (fault.active?.() ?? true)) {
				reached.fired++;
				throw Object.assign(new Error(`${fault.code}: ${file}`), { code: fault.code });
			}
			return stat.call(this, target);
		});
	}
	if (fault.gate) {
		const open = fsp.open;
		vi.spyOn(fsp, "open").mockImplementation(async (target, flags, mode) => {
			if (String(target) === file && (fault.active?.() ?? true)) {
				reached.reads++;
				await fault.gate;
			}
			return open(target, flags, mode);
		});
	}
	return reached;
}

/** A root transcript's record of a Vibe child spawn: `<id>.jsonl` is the Vibe runtime's, not a parked subagent's. */
function vibeSpawnRecord(id: string): string {
	return JSON.stringify({
		type: "custom",
		customType: "vibe-session-lifecycle",
		id: `vibe-spawn-${id}`,
		parentId: null,
		timestamp: "2026-08-25T10:00:02.000Z",
		data: {
			version: 1,
			ownerId: "Main",
			parentSessionId: "main",
			action: "spawn",
			id,
			cli: "fast",
			agent: "sonic",
			childSessionFile: `${id}.jsonl`,
			createdAt: 0,
		},
	});
}

/** Collects unhandled rejections raised until the returned stop function runs. */
function captureUnhandledRejections(): () => string[] {
	const reports: unknown[] = [];
	const listener = (reason: unknown) => reports.push(reason);
	process.on("unhandledRejection", listener);
	return () => {
		process.off("unhandledRejection", listener);
		return reports.map(String);
	};
}

/** Writes `files` (relative to a temp dir), records every directory a scan lists, and returns roster probes. */
async function roster(files: Record<string, string>) {
	const dir = await tempDir("omp-roster-");
	const at = (file: string) => path.join(dir, file);
	for (const file in files) await Bun.write(at(file), files[file]);
	const readdirs: string[] = [];
	const list = FileSessionStorage.prototype.listFilesSync;
	vi.spyOn(FileSessionStorage.prototype, "listFilesSync").mockImplementation(function (
		this: FileSessionStorage,
		dir,
		pattern,
	) {
		if (pattern === "*.jsonl") readdirs.push(dir);
		return list.call(this, dir, pattern);
	});
	const registry = new AgentRegistry();
	return {
		at,
		registry,
		ensure: (root: string) => ensurePersistedRoster(registry, at(root)),
		/** How many times the scan listed `root`'s transcript dir (`<root>` minus `.jsonl`). */
		scans: (root: string) => readdirs.filter(target => target === at(root).slice(0, -".jsonl".length)).length,
		fileOf: (id: string) => registry.get(id)?.sessionFile,
	};
}

/** Two roots each holding a `Worker` child. */
const TWO_ROOTS = {
	"a/main.jsonl": `${header("a")}\n`,
	"b/main.jsonl": `${header("b")}\n`,
	"a/main/Worker.jsonl": transcript(),
	"b/main/Worker.jsonl": transcript(),
};

/**
 * Make the default store ask for `parents` by key, as a key-indexed store asks for a parent transcript it has not
 * loaded: root resolution then awaits `exists` for each of them instead of answering at once, so a test can order or
 * stall those answers.
 */
function askParentsByKey(parents: readonly string[]): void {
	const unloaded = new Set(parents);
	const prototype: SessionStorage = FileSessionStorage.prototype;
	prototype.isLoaded = target => !unloaded.has(target);
	onTestFinished(() => {
		delete prototype.isLoaded;
	});
}

/**
 * Answer the roots' parent-transcript checks in the order `order` lists them.
 * Root resolution asks the session storage whether `<root dir>.jsonl` exists
 * before it latches the root; here each root's check is answered only after
 * the check of the root before it in `order`. Resolves once the last root's
 * answer has arrived.
 */
function answerParentChecksInOrder(order: readonly string[]): Promise<void> {
	const answered = order.map(() => Promise.withResolvers<void>());
	const position = new Map(order.map((root, index) => [`${path.dirname(root)}.jsonl`, index]));
	askParentsByKey([...position.keys()]);
	const realExists = FileSessionStorage.prototype.exists;
	vi.spyOn(FileSessionStorage.prototype, "exists").mockImplementation(async function (
		this: FileSessionStorage,
		target: string,
	) {
		const index = position.get(target);
		if (index === undefined) return realExists.call(this, target);
		await answered[index - 1]?.promise;
		try {
			return await realExists.call(this, target);
		} finally {
			answered[index].resolve();
		}
	});
	return answered[answered.length - 1].promise;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

describe("persisted roster metadata fault settling", () => {
	it("settles a stat fault instead of leaving a rejecting promise pending", async () => {
		// A synchronous storage stat fault must settle without starting the metadata stream.
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": SLOW });
		const statFault = spyOnStat(r.at("main/Worker.jsonl"), { code: "EMFILE" });
		const unhandled = captureUnhandledRejections();
		try {
			expect(await r.ensure("main.jsonl")).toBe(r.at("main.jsonl"));
			expect(statFault.fired).toBe(1);
		} finally {
			expect(unhandled()).toEqual([]);
		}
	}, 10_000);

	it("degrades gracefully and stays retryable when opening a transcript fails", async () => {
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": transcript() });
		const childFile = r.at("main/Worker.jsonl");
		const open = fsp.open;
		let faults = 0;
		vi.spyOn(fsp, "open").mockImplementation(async (target, flags, mode) => {
			if (String(target) === childFile) {
				faults++;
				throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
			}
			return open(target, flags, mode);
		});
		const unhandled = captureUnhandledRejections();
		try {
			expect(await r.ensure("main.jsonl")).toBe(r.at("main.jsonl"));
			// The failed scan dropped its latch, so a retry re-scans.
			expect(await r.ensure("main.jsonl")).toBe(r.at("main.jsonl"));
			expect(r.scans("main.jsonl")).toBe(2);
			expect(faults).toBe(2);
		} finally {
			expect(unhandled()).toEqual([]);
		}
	}, 10_000);

	// A transient fault listing the transcripts (the glob over `<root>/*.jsonl`)
	// or the child directories (the readdir that finds `<root>/Worker/`) must
	// fail the scan, never read as "nothing there" and settle a roster that is
	// missing transcripts for the rest of the process.
	for (const listing of ["transcripts", "child directories"] as const) {
		it(`retries after one transient fault listing ${listing}`, async () => {
			const r = await roster({
				"main.jsonl": `${header("main")}\n`,
				"main/Worker.jsonl": transcript(),
				"main/Worker/Worker.Helper.jsonl": transcript("helper"),
			});
			const rootFile = r.at("main.jsonl");
			const childFile = r.at("main/Worker.jsonl");
			const grandchildFile = r.at("main/Worker/Worker.Helper.jsonl");
			const faultDir = rootFile.slice(0, -".jsonl".length);
			let faults = 0;
			const eio = () => Object.assign(new Error("transient scan I/O"), { code: "EIO" });
			if (listing === "transcripts") {
				const realScanSync = Bun.Glob.prototype.scanSync;
				vi.spyOn(Bun.Glob.prototype, "scanSync").mockImplementation(function (
					this: Bun.Glob,
					options?: Parameters<Bun.Glob["scanSync"]>[0],
				) {
					if (typeof options === "object" && options?.cwd === faultDir && faults++ === 0) throw eio();
					return realScanSync.call(this, options);
				});
			} else {
				const realReaddirSync = fs.readdirSync;
				vi.spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
					if (String(args[0]) === faultDir && faults++ === 0) throw eio();
					return realReaddirSync(...args);
				}) as typeof fs.readdirSync);
			}
			const registry = new AgentRegistry();
			await ensurePersistedRoster(registry, rootFile);
			await ensurePersistedRoster(registry, rootFile);

			expect(faults).toBeGreaterThan(0);
			expect(registry.get("Worker")?.sessionFile).toBe(childFile);
			expect(registry.get("Worker.Helper")?.sessionFile).toBe(grandchildFile);
		}, 10_000);
	}
});

describe("persisted roster latch semantics", () => {
	it("keeps distinct roots latched independently while concurrent same-root calls share one scan", async () => {
		const r = await roster({ "a/main.jsonl": `${header("a")}\n`, "b/main.jsonl": `${header("b")}\n` });
		const firstA = r.ensure("a/main.jsonl");
		const firstB = r.ensure("b/main.jsonl");
		// A's scan is still in flight: a second A call joins it.
		const secondA = r.ensure("a/main.jsonl");

		expect(await Promise.all([firstA, firstB, secondA])).toEqual([
			r.at("a/main.jsonl"),
			r.at("b/main.jsonl"),
			r.at("a/main.jsonl"),
		]);
		expect(r.scans("a/main.jsonl")).toBe(1);
		expect(r.scans("b/main.jsonl")).toBe(1);
	});

	it("serializes scan bodies so a shared child basename is never latched-missed", async () => {
		// With interleaved scans, B would capture the shared id as unregistered, stall on its slow read until A
		// registers, then CAS-skip: a settled latch that never saw its own transcript.
		const r = await roster({ ...TWO_ROOTS, "a/main/Worker.jsonl": SLOW_WITH_INIT });
		const childBGate = Promise.withResolvers<void>();
		const childB = spyOnStat(r.at("b/main/Worker.jsonl"), { gate: childBGate.promise });
		const pA = r.ensure("a/main.jsonl");
		const pB = r.ensure("b/main.jsonl");
		await pA;
		childBGate.resolve();
		await pB;
		// B's metadata read reached the descriptor gate exactly once.
		expect(childB.reads).toBe(1);

		// The later scan's registration is the current one, and B's latch settled with it.
		expect(r.registry.get("Worker")).toMatchObject({ sessionFile: r.at("b/main/Worker.jsonl"), status: "parked" });
		await r.ensure("b/main.jsonl");
		expect(r.scans("b/main.jsonl")).toBe(1);
	}, 10_000);

	// When a call returns, its own root's names point at its own transcripts,
	// whichever root's lookup answers first: a call returns once its own scan
	// has run, before the next queued scan can bind anything. Which root holds
	// a shared name after both calls follows the order the lookups answered,
	// and the other root's latch no longer holds, so its next call scans again.
	for (const aHint of ["a/main.jsonl", "a/main/Lead/Sub.jsonl"]) {
		for (const firstResolved of ["A", "B"] as const) {
			it(`returns each call with its own shared names (A asked first via ${aHint}, ${firstResolved}'s root resolved first)`, async () => {
				const r = await roster({
					"a/main.jsonl": `${header("a")}\n`,
					"a/main/Lead.jsonl": transcript("lead"),
					"a/main/Lead/Sub.jsonl": transcript("sub"),
					"a/main/Worker.jsonl": transcript("worker-a"),
					"a/main/__advisor.jsonl": `${header("advisor-a")}\n`,
					"b/main.jsonl": `${header("b")}\n`,
					"b/main/Worker.jsonl": transcript("worker-b"),
					"b/main/__advisor.jsonl": `${header("advisor-b")}\n`,
				});
				const rootA = r.at("a/main.jsonl");
				const rootB = r.at("b/main.jsonl");
				// A deep hint climbs through the transcripts above it; the last
				// check of each lookup, for `<root dir>.jsonl`, answers in this order.
				answerParentChecksInOrder(firstResolved === "A" ? [rootA, rootB] : [rootB, rootA]);
				const advisorId = `${MAIN_AGENT_ID}/advisor`;
				const sharedNames = () => [r.fileOf("Worker"), r.fileOf(advisorId)];
				const [seenByA, seenByB] = await Promise.all([
					r.ensure(aHint).then(root => ({ root, names: sharedNames() })),
					r.ensure("b/main.jsonl").then(root => ({ root, names: sharedNames() })),
				]);
				expect(seenByA).toEqual({
					root: rootA,
					names: [r.at("a/main/Worker.jsonl"), r.at("a/main/__advisor.jsonl")],
				});
				expect(seenByB).toEqual({
					root: rootB,
					names: [r.at("b/main/Worker.jsonl"), r.at("b/main/__advisor.jsonl")],
				});
			}, 10_000);
		}
	}

	it("answers a warm root without waiting on an earlier call's root lookup", async () => {
		const r = await roster({ "a/main.jsonl": `${header("a")}\n`, "b/main.jsonl": `${header("b")}\n` });
		const rootA = r.at("a/main.jsonl");
		const rootB = r.at("b/main.jsonl");
		await r.ensure("b/main.jsonl");
		// A's root lookup stalls until the test releases it; B's lookup answers
		// at once, and B's roster is already latched.
		const parentOfA = `${path.dirname(rootA)}.jsonl`;
		const parentOfB = `${path.dirname(rootB)}.jsonl`;
		askParentsByKey([parentOfA, parentOfB]);
		const releaseA = Promise.withResolvers<void>();
		const bAnswered = Promise.withResolvers<void>();
		const realExists = FileSessionStorage.prototype.exists;
		vi.spyOn(FileSessionStorage.prototype, "exists").mockImplementation(async function (
			this: FileSessionStorage,
			target: string,
		) {
			if (target === parentOfA) await releaseA.promise;
			const found = await realExists.call(this, target);
			if (target === parentOfB) bAnswered.resolve();
			return found;
		});
		const events: string[] = [];
		const cold = r.ensure("a/main.jsonl");
		const warm = r.ensure("b/main.jsonl").then(root => {
			events.push("B answered");
			return root;
		});
		// One event-loop turn, no delay: a call that does not wait on A's lookup
		// answers in the microtasks that follow its own lookup.
		await bAnswered.promise;
		await Bun.sleep(0);
		events.push("A released");
		releaseA.resolve();
		expect(await warm).toBe(rootB);
		expect(await cold).toBe(rootA);
		expect(events).toEqual(["B answered", "A released"]);
		// B answered from its latch: only its first call scanned.
		expect(r.scans("b/main.jsonl")).toBe(1);
		expect(r.scans("a/main.jsonl")).toBe(1);
	});

	it("joins an in-flight scan without waiting on an earlier call's root lookup", async () => {
		// B's child makes its scan read B's directory entries, an awaited read the test holds.
		const r = await roster({
			"a/main.jsonl": `${header("a")}\n`,
			"b/main.jsonl": `${header("b")}\n`,
			"b/main/Worker.jsonl": transcript(),
		});
		const rootA = r.at("a/main.jsonl");
		const rootB = r.at("b/main.jsonl");
		// A's root lookup stalls until the test releases it; B's lookups answer
		// at once, and B's scan holds at its directory read.
		const parentOfA = `${path.dirname(rootA)}.jsonl`;
		const parentOfB = `${path.dirname(rootB)}.jsonl`;
		askParentsByKey([parentOfA, parentOfB]);
		const releaseA = Promise.withResolvers<void>();
		const secondBAnswered = Promise.withResolvers<void>();
		let bAnswers = 0;
		const realExists = FileSessionStorage.prototype.exists;
		vi.spyOn(FileSessionStorage.prototype, "exists").mockImplementation(async function (
			this: FileSessionStorage,
			target: string,
		) {
			if (target === parentOfA) await releaseA.promise;
			const found = await realExists.call(this, target);
			if (target === parentOfB && ++bAnswers === 2) secondBAnswered.resolve();
			return found;
		});
		const bScanDir = rootB.slice(0, -".jsonl".length);
		const bScanHeld = Promise.withResolvers<void>();
		const scanHold = Promise.withResolvers<void>();
		const realReaddir = fs.promises.readdir;
		vi.spyOn(fs.promises, "readdir").mockImplementation((async (...args: Parameters<typeof fs.promises.readdir>) => {
			if (String(args[0]) === bScanDir) {
				bScanHeld.resolve();
				await scanHold.promise;
			}
			return realReaddir(...args);
		}) as typeof fs.promises.readdir);
		const events: string[] = [];
		// B's first call latches B and starts its scan, and A's call comes next
		// and stalls; once B's scan is in flight, B's second call finds it.
		const firstB = r.ensure("b/main.jsonl");
		const cold = r.ensure("a/main.jsonl");
		await bScanHeld.promise;
		const joined = r.ensure("b/main.jsonl").then(root => {
			events.push("second B answered");
			return root;
		});
		// One event-loop turn, no delay, after each step: the calls that do not
		// wait on A's lookup move on in the microtasks that follow it.
		await secondBAnswered.promise;
		await Bun.sleep(0);
		scanHold.resolve();
		expect(await firstB).toBe(rootB);
		await Bun.sleep(0);
		events.push("A released");
		releaseA.resolve();
		expect(await joined).toBe(rootB);
		expect(await cold).toBe(rootA);
		expect(events).toEqual(["second B answered", "A released"]);
		// The second B call joined the first one's scan.
		expect(r.scans("b/main.jsonl")).toBe(1);
	});

	it("scans a new root while an earlier call's root lookup stays stalled", async () => {
		const r = await roster({
			"a/main.jsonl": `${header("a")}\n`,
			"b/main.jsonl": `${header("b")}\n`,
			"b/main/Worker.jsonl": transcript(),
		});
		const rootA = r.at("a/main.jsonl");
		const rootB = r.at("b/main.jsonl");
		// A's root lookup does not answer until the end of the test.
		const parentOfA = `${path.dirname(rootA)}.jsonl`;
		askParentsByKey([parentOfA]);
		const releaseA = Promise.withResolvers<void>();
		const realExists = FileSessionStorage.prototype.exists;
		vi.spyOn(FileSessionStorage.prototype, "exists").mockImplementation(async function (
			this: FileSessionStorage,
			target: string,
		) {
			if (target === parentOfA) await releaseA.promise;
			return realExists.call(this, target);
		});
		const stalled = r.ensure("a/main.jsonl");
		try {
			// B is a new root on healthy storage: it is latched, scanned and
			// answered while A's lookup is still out.
			expect(await r.ensure("b/main.jsonl")).toBe(rootB);
			expect(r.scans("b/main.jsonl")).toBe(1);
			expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
			expect(r.scans("a/main.jsonl")).toBe(0);
		} finally {
			releaseA.resolve();
		}
		expect(await stalled).toBe(rootA);
	}, 10_000);

	it("keeps the scan queue moving after a failed root scan", async () => {
		const r = await roster(TWO_ROOTS);
		const statFault = spyOnStat(r.at("a/main/Worker.jsonl"), { code: "EACCES" });

		expect(await Promise.all([r.ensure("a/main.jsonl"), r.ensure("b/main.jsonl")])).toEqual([
			r.at("a/main.jsonl"),
			r.at("b/main.jsonl"),
		]);
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
		// A's retry faults again, so B's ownership must survive the re-scan.
		await r.ensure("a/main.jsonl");
		expect(r.scans("a/main.jsonl")).toBe(2);
		expect(statFault.fired).toBe(2);
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
	});

	it("bounds remembered latches by evicting only settled ones", async () => {
		const rootCount = MAX_PERSISTED_ROSTER_LATCHES + 1;
		const root = (index: number) => `root-${index}/main.jsonl`;
		// Each root holds a child, so its scan reads its directory's entries (an awaited read) before it settles.
		const files: Record<string, string> = {};
		for (let index = 0; index < rootCount; index++) {
			files[root(index)] = "";
			files[`root-${index}/main/Worker${index}.jsonl`] = transcript(`worker${index}`);
		}
		const r = await roster(files);
		const roots = Array.from({ length: rootCount }, (_, index) => r.at(root(index)));
		// The storage resolves the roots in reverse call order (root 32 first,
		// root 0 last), so the latches are inserted in that order too: eviction
		// age must still follow the order the calls were made in.
		const lastRootResolved = answerParentChecksInOrder([...roots].reverse());
		// Every scan holds at its directory read until every call has latched its
		// root: the first scan waits there and the rest queue behind it, so every
		// latch is inserted (unsettled) before any scan settles. The bound
		// overflow at the 33rd insertion can only prune settled entries — there
		// are none yet.
		const rootScanDirs = new Set(roots.map(file => file.slice(0, -".jsonl".length)));
		const scanHold = Promise.withResolvers<void>();
		let holding = true;
		let heldReads = 0;
		const realReaddir = fs.promises.readdir;
		vi.spyOn(fs.promises, "readdir").mockImplementation((async (...args: Parameters<typeof fs.promises.readdir>) => {
			if (holding && rootScanDirs.has(String(args[0]))) {
				heldReads++;
				await scanHold.promise;
			}
			return realReaddir(...args);
		}) as typeof fs.promises.readdir);
		const calls = Promise.all(roots.map((_, index) => r.ensure(root(index))));
		// One event-loop turn, no delay: each call latches its root in the
		// microtasks that follow its own answer, and root 0's is the last one.
		await lastRootResolved;
		await Bun.sleep(0);
		holding = false;
		scanHold.resolve();
		const resolved = await calls;
		// The hold is on the scan path: exactly the first scan reached it.
		expect(heldReads).toBe(1);
		for (const file of resolved) expect(file).toBeDefined();
		// All 33 scans were queued or in flight when the 33rd latch was inserted;
		// none was evicted, so root 0's settled latch still dedupes a repeat.
		await r.ensure(root(0));
		expect(r.scans(root(0))).toBe(1);
		// A new root overflows the bound: the settled roots of the oldest calls, 0 and 1, are forgotten, root 2 is not.
		await r.ensure(root(rootCount));
		await r.ensure(root(2));
		expect(r.scans(root(2))).toBe(1);
		await r.ensure(root(0));
		expect(r.scans(root(0))).toBe(2);
	}, 10_000);

	it("refreshes only the superseded refs of a root when another root took them over (A→B→A)", async () => {
		const r = await roster({
			"a/main.jsonl": `${header("a")}\n`,
			"b/main.jsonl": `${header("b")}\n`,
			"a/main/Worker1.jsonl": transcript("worker1"),
			"a/main/Worker2.jsonl": transcript("worker2"),
			"b/main/Worker1.jsonl": transcript("worker1"),
		});
		const files = () => [r.fileOf("Worker1"), r.fileOf("Worker2")];
		await r.ensure("a/main.jsonl");
		expect(files()).toEqual([r.at("a/main/Worker1.jsonl"), r.at("a/main/Worker2.jsonl")]);
		// B owns only Worker1: it replaces just that one.
		await r.ensure("b/main.jsonl");
		expect(files()).toEqual([r.at("b/main/Worker1.jsonl"), r.at("a/main/Worker2.jsonl")]);
		// A's latch detects Worker1 moved and re-scans, restoring it without touching Worker2.
		await r.ensure("a/main.jsonl");
		expect(files()).toEqual([r.at("a/main/Worker1.jsonl"), r.at("a/main/Worker2.jsonl")]);
		expect(r.registry.get("Worker1")?.status).toBe("parked");
		expect(r.scans("a/main.jsonl")).toBe(2);
		// A's restored latch is valid again.
		await r.ensure("a/main.jsonl");
		expect(r.scans("a/main.jsonl")).toBe(2);
		// B's latch is stale again; revisiting B refreshes it, still leaving Worker2 on A.
		await r.ensure("b/main.jsonl");
		expect(files()).toEqual([r.at("b/main/Worker1.jsonl"), r.at("a/main/Worker2.jsonl")]);
		expect(r.scans("b/main.jsonl")).toBe(2);
	}, 10_000);

	it("keeps a settled latch through a vanished transcript but re-scans once its restored ref was released", async () => {
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": transcript() });
		await r.ensure("main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("main/Worker.jsonl"));

		// The ref's id+file identity is intact even though the transcript is gone.
		await fsp.rm(r.at("main/Worker.jsonl"));
		await r.ensure("main.jsonl");
		expect(r.scans("main.jsonl")).toBe(1);

		await Bun.write(r.at("main/Worker.jsonl"), transcript());
		expect(r.registry.unregister("Worker")).toBe(true);
		await r.ensure("main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("main/Worker.jsonl"));
		expect(r.scans("main.jsonl")).toBe(2);
	}, 10_000);

	it("awaits filesystem calls in a rescan only for the transcripts it restores", async () => {
		const dir = await tempDir("omp-roster-rescan-awaits-");
		const rootFile = path.join(dir, "main.jsonl");
		const workerFile = path.join(dir, "main", "Worker.jsonl");
		const leadFile = path.join(dir, "main", "Lead.jsonl");
		const helperFile = path.join(dir, "main", "Lead", "Lead.Helper.jsonl");
		await Bun.write(rootFile, `${header("main")}\n`);
		await Bun.write(workerFile, transcript("worker"));
		await Bun.write(leadFile, transcript("lead"));
		await Bun.write(helperFile, transcript("helper"));
		const registry = new AgentRegistry();
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Lead.Helper")?.sessionFile).toBe(helperFile);
		// Each awaited filesystem call is at least one event-loop turn. A rescan
		// follows each release of a restored ref (each time a subagent that is
		// not kept alive ends), and while one that awaited calls for every
		// transcript and directory runs, every agent:// and history:// read, every
		// message to a parked agent and every subagent start waits for it.
		const awaited: string[] = [];
		const realReaddir = fs.promises.readdir;
		vi.spyOn(fs.promises, "readdir").mockImplementation(((target: fs.PathLike, options?: unknown) => {
			awaited.push(String(target));
			return realReaddir(target, options as never);
		}) as unknown as typeof fs.promises.readdir);
		const realAccess = fs.promises.access;
		vi.spyOn(fs.promises, "access").mockImplementation((target: fs.PathLike, mode?: number) => {
			awaited.push(String(target));
			return realAccess(target, mode);
		});
		// Written after the first scan: the rescan still finds them.
		const lateFile = path.join(dir, "main", "Late.jsonl");
		const childFile = path.join(dir, "main", "Worker", "Worker.Child.jsonl");
		await Bun.write(lateFile, transcript("late"));
		await Bun.write(childFile, transcript("child"));
		expect(registry.unregister("Worker")).toBe(true);
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker")).toMatchObject({ status: "parked", sessionFile: workerFile });
		expect(registry.get("Late")).toMatchObject({ status: "parked", sessionFile: lateFile });
		expect(registry.get("Worker.Child")).toMatchObject({
			status: "parked",
			sessionFile: childFile,
			parentId: "Worker",
		});
		expect(registry.get("Lead.Helper")?.sessionFile).toBe(helperFile);
		// Lead and Lead.Helper are registered and unchanged: nothing is awaited for them.
		expect(awaited.filter(target => target.includes(`${path.sep}Lead`))).toEqual([]);
		expect(awaited.length).toBeGreaterThan(0);
	}, 10_000);

	it("yields to the event loop only after running 16 ms without awaiting", async () => {
		const dir = await tempDir("omp-roster-yield-by-time-");
		const rootFile = path.join(dir, "main.jsonl");
		await Bun.write(rootFile, `${header("main")}\n`);
		for (let index = 0; index < 64; index++) {
			await Bun.write(path.join(dir, "main", `Worker${index}.Child.jsonl`), transcript(`w${index}`));
		}
		// Each transcript the scan registers awaits reads, and in a busy process
		// each awaited read lasts a whole event-loop turn: here 20 ms. An awaited
		// read already gives the loop its turn, so a yield soon after one only
		// costs another, as a yield for every 16 transcripts did. Each yield must
		// come at least 16 ms after the last awaited read returned. A count of
		// yields would also depend on how often a loaded box deschedules the
		// process, which this measures as time and so allows.
		let lastAwaitReturn = performance.now();
		const realAccess = fs.promises.access;
		vi.spyOn(fs.promises, "access").mockImplementation(async (target: fs.PathLike, mode?: number) => {
			try {
				await new Promise(resolve => setTimeout(resolve, 20));
				return await realAccess(target, mode);
			} finally {
				lastAwaitReturn = performance.now();
			}
		});
		const realSleep = Bun.sleep;
		const sinceAwait: number[] = [];
		vi.spyOn(Bun, "sleep").mockImplementation((ms: number | Date) => {
			if (ms === 0) sinceAwait.push(performance.now() - lastAwaitReturn);
			return realSleep(ms);
		});
		const registry = new AgentRegistry();
		lastAwaitReturn = performance.now();
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker63.Child")?.status).toBe("parked");
		// 1 ms below the bound for timer rounding.
		expect(sinceAwait.filter(gap => gap < 15)).toEqual([]);
	}, 60_000);

	it("lets a timer run during a rescan of many small registered directories", async () => {
		const dir = await tempDir("omp-roster-yield-nested-");
		const rootFile = path.join(dir, "main.jsonl");
		await Bun.write(rootFile, `${header("main")}\n`);
		for (let index = 0; index < 40; index++) {
			const top = path.join(dir, "main", `Lead${index}.jsonl`);
			await Bun.write(top, transcript(`lead${index}`));
			await Bun.write(
				path.join(dir, "main", `Lead${index}`, `Lead${index}.Helper.jsonl`),
				transcript(`helper${index}`),
			);
		}
		const registry = new AgentRegistry();
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Lead39.Helper")?.status).toBe("parked");
		// Every ref is registered, so the rescan awaits no read; each directory
		// takes 1 ms here. A clock that started again in each directory, or
		// after each child directory, never reached 16 ms, and the walk held the
		// event loop for all 41 directories.
		const realListFilesSync = FileSessionStorage.prototype.listFilesSync;
		vi.spyOn(FileSessionStorage.prototype, "listFilesSync").mockImplementation(function (
			this: FileSessionStorage,
			...args: Parameters<FileSessionStorage["listFilesSync"]>
		) {
			const end = performance.now() + 1;
			while (performance.now() < end) {}
			return Reflect.apply(realListFilesSync, this, args);
		});
		let scanning = true;
		let ranDuringScan = false;
		setTimeout(() => {
			ranDuringScan = scanning;
		}, 0);
		await registerPersistedSubagents(registry, rootFile, { hydrateHistory: false });
		scanning = false;
		expect(ranDuringScan).toBe(true);
	}, 20_000);

	it("honors a Vibe spawn record the root transcript gained after an earlier read", async () => {
		const dir = await tempDir("omp-roster-vibe-appended-");
		const rootFile = path.join(dir, "main.jsonl");
		await Bun.write(rootFile, `${header("main")}\n`);
		await Bun.write(path.join(dir, "main", "Worker.jsonl"), transcript("worker"));
		const registry = new AgentRegistry();
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker")?.status).toBe("parked");
		// A Vibe child spawned after that read: its transcript is the Vibe
		// runtime's, never a parked subagent's.
		fs.appendFileSync(rootFile, `${vibeSpawnRecord("Pair")}\n`);
		await Bun.write(path.join(dir, "main", "Pair.jsonl"), transcript("pair"));
		expect(registry.unregister("Worker")).toBe(true);
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker")?.status).toBe("parked");
		expect(registry.get("Pair")).toBeUndefined();
	});

	it("reads a root transcript rewritten past its last read again from its start", async () => {
		const dir = await tempDir("omp-roster-vibe-rewritten-");
		const rootFile = path.join(dir, "main.jsonl");
		const note = (bytes: number) =>
			JSON.stringify({ type: "custom", customType: "note", id: "n", data: "x".repeat(bytes) });
		await Bun.write(rootFile, `${header("main")}\n${note(2000)}\n`);
		await Bun.write(path.join(dir, "main", "Worker.jsonl"), transcript("worker"));
		const registry = new AgentRegistry();
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker")?.status).toBe("parked");
		// A whole-file rewrite (pruning, a header change) shortens an earlier
		// line, and the file grows past the last read's offset again: the
		// offset now falls inside the spawn record, which a read from there
		// would skip as a broken line.
		await Bun.write(rootFile, `${header("main")}\n${note(1900)}\n${vibeSpawnRecord("Pair")}\n`);
		await Bun.write(path.join(dir, "main", "Pair.jsonl"), transcript("pair"));
		expect(registry.unregister("Worker")).toBe(true);
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker")?.status).toBe("parked");
		expect(registry.get("Pair")).toBeUndefined();
	});

	it("reads a root transcript rewritten in place with the same length again from its start", async () => {
		const dir = await tempDir("omp-roster-vibe-in-place-");
		const rootFile = path.join(dir, "main.jsonl");
		const note = (bytes: number) =>
			JSON.stringify({ type: "custom", customType: "note", id: "n", data: "x".repeat(bytes) });
		const tail = note(200);
		const spawn = vibeSpawnRecord("Pair");
		// `note(spawn.length + 101)` is as long as the spawn record, a newline and `note(100)`.
		await Bun.write(rootFile, `${header("main")}\n${note(spawn.length + 101)}\n${tail}\n`);
		await Bun.write(path.join(dir, "main", "Worker.jsonl"), transcript("worker"));
		const registry = new AgentRegistry();
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker")?.status).toBe("parked");
		// Rewritten in place (same file, same length, same last line): a spawn
		// record now sits before every byte an earlier read covered.
		const before = fs.statSync(rootFile);
		fs.writeFileSync(rootFile, `${header("main")}\n${spawn}\n${note(100)}\n${tail}\n`);
		const after = fs.statSync(rootFile);
		expect([after.ino, after.size]).toEqual([before.ino, before.size]);
		await Bun.write(path.join(dir, "main", "Pair.jsonl"), transcript("pair"));
		expect(registry.unregister("Worker")).toBe(true);
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker")?.status).toBe("parked");
		expect(registry.get("Pair")).toBeUndefined();
	});

	it("honors a Vibe spawn record that ends the root transcript without a newline", async () => {
		const dir = await tempDir("omp-roster-vibe-last-line-");
		const rootFile = path.join(dir, "main.jsonl");
		await Bun.write(rootFile, `${header("main")}\n${vibeSpawnRecord("Pair")}`);
		await Bun.write(path.join(dir, "main", "Pair.jsonl"), transcript("pair"));
		const registry = new AgentRegistry();
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Pair")).toBeUndefined();
	});

	it("asks who holds each transcript without taking or creating its lease", async () => {
		const dir = await tempDir("omp-roster-lease-probe-");
		const rootFile = path.join(dir, "main.jsonl");
		await Bun.write(rootFile, `${header(`main-${crypto.randomUUID()}`)}\n`);
		const sessionIds = Array.from({ length: 3 }, (_, index) => `probe-${index}-${crypto.randomUUID()}`);
		for (const [index, sessionId] of sessionIds.entries()) {
			await Bun.write(path.join(dir, "main", `Worker${index}.jsonl`), transcript(sessionId));
		}
		const registry = new AgentRegistry();
		await ensurePersistedRoster(registry, rootFile);
		expect(registry.get("Worker2")?.status).toBe("parked");
		// The scan asks two or three times per transcript whether a live session
		// holds it. Taking the lease to ask created and locked a sidecar in the
		// shared owners directory for every transcript (62,891 of them on one
		// box), and in a tree of 2,400 transcripts that was most of a first scan
		// of 90 s. A query of the lease leaves nothing behind.
		const ownersDir = process.env.PI_TEST_SESSION_OWNERS_DIR;
		expect(ownersDir).toBeString();
		const sidecars = sessionIds.filter(sessionId => fs.existsSync(path.join(ownersDir!, `${sessionId}.lock`)));
		expect(sidecars).toEqual([]);
	});

	// The Windows branch is driven by `process.platform`, and its take-and-
	// release is seen here through the POSIX lock file it leaves; a real
	// Windows lease is a named mutex with no file, so this runs on POSIX only.
	it.skipIf(process.platform === "win32")("asks by taking and releasing the lease on Windows", async () => {
		const dir = await tempDir("omp-roster-lease-probe-win32-");
		const sessionId = `probe-win32-${crypto.randomUUID()}`;
		const journal = path.join(dir, "Worker.jsonl");
		fs.writeFileSync(journal, transcript(sessionId));
		// A private owners directory, made here: on the Windows branch the lease
		// path skips creating it, so the test cannot rely on one an earlier
		// probe left. Owner-only, as the POSIX lease lookup below requires of
		// the directory it reads, or it answers no lease state at all.
		const ownersDir = path.join(dir, "owners");
		fs.mkdirSync(ownersDir, { mode: 0o700 });
		const savedOwnersDir = process.env.PI_TEST_SESSION_OWNERS_DIR;
		process.env.PI_TEST_SESSION_OWNERS_DIR = ownersDir;
		try {
			// On Windows the non-taking query lists every named object on each
			// call: the probe takes and releases the lease there, as before.
			const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			try {
				expect(sessionJournalLiveness(journal)).toBe("free");
			} finally {
				Object.defineProperty(process, "platform", platform);
			}
			expect(fs.readdirSync(ownersDir)).toEqual([`${sessionId}.lock`]);
			expect(isSessionLeaseHeld(sessionId)).toBe(false);
		} finally {
			process.env.PI_TEST_SESSION_OWNERS_DIR = savedOwnersDir;
		}
	});

	// chmod does not restrict root, and Windows has no POSIX mode bits.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"re-scans a root whose transcript directory could not be read",
		async () => {
			const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": transcript() });
			const rootFile = r.at("main.jsonl");
			const childFile = r.at("main/Worker.jsonl");
			const dir = rootFile.slice(0, -".jsonl".length);
			await fs.promises.chmod(dir, 0o000);
			try {
				expect(await r.ensure("main.jsonl")).toBe(rootFile);
				expect(r.registry.get("Worker")).toBeUndefined();
			} finally {
				await fs.promises.chmod(dir, 0o755);
			}
			await r.ensure("main.jsonl");
			expect(r.registry.get("Worker")?.sessionFile).toBe(childFile);
			expect(r.scans("main.jsonl")).toBe(2);
		},
		10_000,
	);

	it("keeps a settled latch valid for a tombstoned transcript", async () => {
		const r = await roster({
			"main.jsonl": `${header("main")}\n`,
			"main/Worker.jsonl": transcript(),
			"main/Worker.jsonl.tombstone": "",
		});
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")).toMatchObject({ status: "aborted", sessionFile: r.at("main/Worker.jsonl") });
		await r.ensure("main.jsonl");
		expect(r.scans("main.jsonl")).toBe(1);
	}, 10_000);

	it("retries a supersession refresh whose scan failed", async () => {
		const r = await roster(TWO_ROOTS);
		let failChildA = false;
		const statFault = spyOnStat(r.at("a/main/Worker.jsonl"), { code: "EACCES", active: () => failChildA });
		await r.ensure("a/main.jsonl");
		await r.ensure("b/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));

		// A's refresh faults and drops the latch: B's ref stays current and the failure stays retryable.
		failChildA = true;
		await r.ensure("a/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
		expect(r.scans("a/main.jsonl")).toBe(2);
		expect(statFault.fired).toBe(1);
		failChildA = false;
		await r.ensure("a/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("a/main/Worker.jsonl"));
		expect(r.scans("a/main.jsonl")).toBe(3);
	}, 10_000);
});

describe("persisted roster refresh of the root's Vibe children", () => {
	const vibeSpawn = (id: string) =>
		JSON.stringify({
			type: "custom",
			customType: "vibe-session-lifecycle",
			id: `spawn-${id}`,
			parentId: null,
			timestamp: "2026-08-25T10:00:02.000Z",
			data: {
				version: 1,
				ownerId: "Main",
				parentSessionId: "main",
				action: "spawn",
				id,
				cli: "fast",
				agent: "sonic",
				childSessionFile: `${id}.jsonl`,
				createdAt: 1,
			},
		});
	const filler = (length: number) =>
		JSON.stringify({
			type: "message",
			id: "long",
			parentId: null,
			timestamp: "2026-08-25T10:00:03.000Z",
			message: { role: "user", content: [{ type: "text", text: "x".repeat(length) }] },
		});
	const HEADER_LINE = `${header("main")}\n`;
	/** Filler text that starts the line after it 32 bytes before the end of the scan's first 1 MiB read. */
	const FILLER_TEXT = 1024 * 1024 - 32 - HEADER_LINE.length - filler(0).length - 1;

	/** Counts the bytes every `FileHandle` reads from here on, however its reader opened it; `file` only supplies the prototype. */
	async function watchReads(file: string): Promise<() => Promise<number>> {
		const probe = await fsp.open(file);
		const proto: fs.promises.FileHandle = Object.getPrototypeOf(probe);
		await probe.close();
		const read = vi.spyOn(proto, "read");
		return async () => {
			let bytes = 0;
			for (const result of read.mock.results) bytes += ((await result.value) as { bytesRead: number }).bytesRead;
			return bytes;
		};
	}

	/** A root whose Vibe spawn record crosses a read boundary, and a live `Worker` the first scan records as this root's, already scanned. */
	async function scannedRoot() {
		const r = await roster({
			"main.jsonl": `${HEADER_LINE}${filler(FILLER_TEXT)}\n${vibeSpawn("EarlyVibe")}\n`,
			"main/Worker.jsonl": transcript(),
			"main/EarlyVibe.jsonl": transcript(),
		});
		r.registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: r.at("main/Worker.jsonl"),
			status: "running",
		});
		await r.ensure("main.jsonl");
		expect(r.registry.get("EarlyVibe")).toBeUndefined();
		await Bun.write(r.at("main/LateVibe.jsonl"), transcript());
		return r;
	}

	it("reads only what the root appended when a finished subagent's refresh rescans it", async () => {
		const r = await scannedRoot();
		// The session loader reads a record spread over several lines, with its tag spelled through escapes.
		const late = JSON.stringify(JSON.parse(vibeSpawn("LateVibe")), null, 2);
		await fsp.appendFile(
			r.at("main.jsonl"),
			`${late.replace("vibe-session-lifecycle", "vibe\\u002dsession-lifecycle")}\n`,
		);
		const bytesRead = await watchReads(r.at("main.jsonl"));
		// The one-shot worker finishes: the next refresh rescans the root's tree to park its transcript.
		r.registry.unregister("Worker");
		await r.ensure("main.jsonl");

		expect(r.scans("main.jsonl")).toBe(2);
		expect(r.registry.get("Worker")?.status).toBe("parked");
		expect(r.registry.get("EarlyVibe")).toBeUndefined();
		expect(r.registry.get("LateVibe")).toBeUndefined();
		expect(await bytesRead()).toBeLessThan(FILLER_TEXT);
	});

	it("reads a root replaced by a rename afresh", async () => {
		const r = await scannedRoot();
		// A rewrite of the same length and ending moves a spawn record before where the last scan stopped reading.
		const late = vibeSpawn("LateVibe");
		const staged = r.at("main.jsonl.tmp");
		await Bun.write(
			staged,
			`${HEADER_LINE}${late}\n${filler(FILLER_TEXT - late.length - 1)}\n${vibeSpawn("EarlyVibe")}\n`,
		);
		await fsp.rename(staged, r.at("main.jsonl"));
		r.registry.unregister("Worker");
		await r.ensure("main.jsonl");

		expect(r.registry.get("Worker")?.status).toBe("parked");
		expect(r.registry.get("EarlyVibe")).toBeUndefined();
		expect(r.registry.get("LateVibe")).toBeUndefined();
	});
});
