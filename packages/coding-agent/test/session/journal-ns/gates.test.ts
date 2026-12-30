import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createInitializedDirectory,
	type DirectoryRef,
	type FamilyRef,
	gateCovers,
	type GateToken,
	inspectDirectory,
	isRefusal,
	JournalNsUsageError,
	NS_DIR,
	resolveDirectory,
	resolveFamily,
	tryWithGates,
} from "../../../src/session/journal-ns";
import { allocateSlot } from "../../../src/session/journal-ns/decision-record";
import { leaseRecordPath } from "../../../src/session/journal-ns/domain";
import { ambientGateToken, domainUnderGate } from "../../../src/session/journal-ns/gates";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import {
	allocationLines,
	appendBulkAllocations,
	countGateLocks,
	countMetadataReads,
	failGatePrimitive,
	runNsChildSync,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

/**
 * Spy on `fs.readdirSync`: while `armed()` is true, the first typed listing of `dir` throws EIO ("the fixture's listing
 * failed"); every other call runs.
 */
function failListing(dir: string, armed: () => boolean): { readonly faults: () => number; restore(): void } {
	const real = Reflect.get(fs, "readdirSync") as (...args: unknown[]) => unknown;
	let faults = 0;
	const spy = spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
		const typed =
			typeof options === "object" && options !== null && "withFileTypes" in options && options.withFileTypes;
		if (faults === 0 && typed && armed() && path.resolve(target.toString()) === path.resolve(dir)) {
			faults++;
			throw Object.assign(new Error("the fixture's listing failed"), { code: "EIO" });
		}
		return Reflect.apply(real, fs, [target, options]);
	}) as never);
	return { faults: () => faults, restore: () => spy.mockRestore() };
}

function family(target: string): FamilyRef {
	const resolved = resolveFamily(target, "mutate");
	if (isRefusal(resolved)) throw new Error(`${target} did not resolve: ${JSON.stringify(resolved)}`);
	return resolved;
}

function directoryRef(dir: string): DirectoryRef {
	const resolved = resolveDirectory(dir, "mutate");
	if (isRefusal(resolved)) throw new Error(`${dir} did not resolve: ${JSON.stringify(resolved)}`);
	return resolved;
}

/** In a second process: take the gate of `target`'s directory once and report what came back. */
function childTriesGate(...targets: string[]): unknown[] {
	return runNsChildSync(`
for (const target of ${JSON.stringify(targets)}) {
	const fam = ns.resolveFamily(target, "mutate");
	say(ns.isRefusal(fam) ? fam : ns.tryWithGates([fam], () => "ran"));
}`);
}

/** Whether names fold case where `dir` lives: the expected probed policy. */
function expectedPolicy(dir: string): "exact" | "ascii-fold" {
	const probe = path.join(dir, "Probe-Case");
	fs.writeFileSync(probe, "");
	try {
		return fs.existsSync(path.join(dir, "probe-case")) ? "ascii-fold" : "exact";
	} finally {
		fs.unlinkSync(probe);
	}
}

/**
 * Run `body` while recording the gated steps of every commit (the body appends its own) and the directories whose
 * domain is read without their gate.
 */
function withGateTrace<T>(body: (steps: string[]) => T): {
	readonly value: T;
	readonly steps: string[];
	readonly ungated: string[];
} {
	const steps: string[] = [];
	const ungated: string[] = [];
	__setJournalNsHooksForTests({
		gatedStep: (step, dir) => steps.push(`${step} ${dir}`),
		ungatedDomainRead: dir => ungated.push(dir),
	});
	try {
		return { value: body(steps), steps, ungated };
	} finally {
		__setJournalNsHooksForTests(undefined);
	}
}

describe("journal-ns domains and gates", () => {
	let scratch: TmpDomain;

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		scratch.remove();
	});

	it("createInitializedDirectory makes a ready domain and refuses an existing directory", () => {
		const dir = path.join(scratch.root, "fresh");
		const status = createInitializedDirectory(dir, "archive");
		const stat = fs.statSync(dir, { bigint: true });
		expect(status).toEqual({
			dir,
			identity: { volume: String(stat.dev), fileId: String(stat.ino) },
			state: "ready",
			role: "archive",
			namePolicy: expectedPolicy(scratch.root),
		});
		expect(inspectDirectory(dir)).toEqual(status);
		if (process.platform !== "win32") expect(fs.statSync(path.join(dir, NS_DIR)).mode & 0o777).toBe(0o700);
		const registry = JSON.parse(fs.readFileSync(path.join(dir, NS_DIR, "registry"), "utf8"));
		expect(registry).toMatchObject({
			format: "omp-ns/1",
			dir: { volume: String(stat.dev), fileId: String(stat.ino) },
			state: "ready",
			customJournals: [],
		});
		expect(allocationLines(dir)).toEqual([]);

		// An existing directory is occupied, not a lock-domain refusal, and stays uninitialized.
		const existing = path.join(scratch.root, "existing");
		fs.mkdirSync(existing);
		expect(createInitializedDirectory(existing, "sessions")).toEqual({ kind: "occupied", path: existing });
		expect(fs.existsSync(path.join(existing, NS_DIR))).toBe(false);
		expect(inspectDirectory(existing)).toMatchObject({ dir: existing, state: "uninitialized" });

		// A ready domain is occupied too, and its registry is untouched.
		expect(createInitializedDirectory(dir, "sessions")).toEqual({ kind: "occupied", path: dir });
		expect(JSON.parse(fs.readFileSync(path.join(dir, NS_DIR, "registry"), "utf8"))).toEqual(registry);
	});

	it("an uninitialized directory resolves for read and refuses for mutate", () => {
		const dir = path.join(scratch.root, "legacy");
		fs.mkdirSync(dir);
		const stat = fs.statSync(dir, { bigint: true });
		expect(resolveFamily(path.join(dir, "a.jsonl"), "read")).toEqual({
			__brand: "FamilyRef",
			path: path.join(dir, "a.jsonl"),
			dir,
			dirIdentity: { volume: String(stat.dev), fileId: String(stat.ino) },
			stem: "a",
			entry: "journal",
			slotKey: "a.jsonl",
		});
		expect(resolveFamily(path.join(dir, "a.jsonl"), "mutate")).toEqual({
			kind: "lock-domain-unavailable",
			dir,
			reason: expect.any(String),
			rerun: `omp session init-file-storage --apply --session-dir ${dir}`,
		});
		// Control: the same name in a ready domain resolves for mutate.
		expect(isRefusal(resolveFamily(path.join(scratch.dir, "a.jsonl"), "mutate"))).toBe(false);
	});

	it("a child process gets busy while this process holds the gate, and a different directory does not contend", () => {
		const other = scratch.domain("other").dir;
		const held = family(path.join(scratch.dir, "a.jsonl"));
		const seen = tryWithGates([held], () =>
			childTriesGate(path.join(scratch.dir, "b.jsonl"), path.join(other, "c.jsonl")),
		);
		expect(seen).toEqual([{ kind: "busy", path: scratch.dir }, "ran"]);
		// Released: the child takes it.
		expect(childTriesGate(path.join(scratch.dir, "b.jsonl"))).toEqual(["ran"]);
	});

	it("takes one gate for two spellings of one directory", () => {
		const link = path.join(scratch.root, "link-to-sessions");
		fs.symlinkSync(scratch.dir, link, "dir");
		const rootLink = path.join(scratch.root, "root-link");
		fs.symlinkSync(scratch.root, rootLink, "dir");
		const relative = path.relative(process.cwd(), scratch.dir);
		const families = [
			family(path.join(scratch.dir, "a.jsonl")),
			family(path.join(link, "b.jsonl")),
			family(path.join(relative, "c.jsonl")),
			family(path.join(rootLink, "sessions", "d.jsonl")),
		];
		// The relative spelling resolves to the absolute one; the two links are spellings of their own.
		expect(new Set(families.map(f => f.dir)).size).toBe(3);
		const locks = countGateLocks();
		try {
			expect(tryWithGates(families, () => "ran")).toBe("ran");
			expect(locks.calls()).toBe(1);
		} finally {
			locks.restore();
		}
	});

	it("two hard links of one journal in one directory are one gate", () => {
		const a = path.join(scratch.dir, "a.jsonl");
		fs.writeFileSync(a, '{"type":"session"}\n');
		fs.linkSync(a, path.join(scratch.dir, "b.jsonl"));
		const families = [family(a), family(path.join(scratch.dir, "b.jsonl"))];
		const locks = countGateLocks();
		try {
			expect(tryWithGates(families, () => "ran")).toBe("ran");
			expect(locks.calls()).toBe(1);
		} finally {
			locks.restore();
		}
	});

	it("refuses a route substituted after resolve", () => {
		const resolved = family(path.join(scratch.dir, "a.jsonl"));
		fs.renameSync(scratch.dir, path.join(scratch.root, "sessions.moved"));
		// Another ready domain takes the place of the resolved directory.
		expect(isRefusal(createInitializedDirectory(scratch.dir, "sessions"))).toBe(false);
		let ran = false;
		expect(
			tryWithGates([resolved], () => {
				ran = true;
			}),
		).toMatchObject({ kind: "changed", path: resolved.path });
		expect(ran).toBe(false);
		// Control: the same name resolved again in the new directory takes its gate.
		expect(tryWithGates([family(path.join(scratch.dir, "a.jsonl"))], () => "ran")).toBe("ran");
	});

	it("the gate is the directory itself: removing an unrelated sidecar does not change it", () => {
		for (const name of ["a.jsonl.spend", ".a.jsonl.lock", ".a.jsonl.lock.os", "notes.txt"]) {
			fs.writeFileSync(path.join(scratch.dir, name), "");
		}
		const held = family(path.join(scratch.dir, "a.jsonl"));
		const seen = tryWithGates([held], () => {
			for (const name of ["a.jsonl.spend", ".a.jsonl.lock", ".a.jsonl.lock.os", "notes.txt"]) {
				fs.unlinkSync(path.join(scratch.dir, name));
			}
			return childTriesGate(path.join(scratch.dir, "a.jsonl"));
		});
		expect(seen).toEqual([{ kind: "busy", path: scratch.dir }]);
		expect(childTriesGate(path.join(scratch.dir, "a.jsonl"))).toEqual(["ran"]);
	});

	it("a removed or substituted lease record refuses, never bootstraps", async () => {
		const resolved = family(path.join(scratch.dir, "a.jsonl"));
		const slot = tryWithGates([resolved], gates => allocateSlot(domainUnderGate(gates, resolved), resolved.slotKey));
		if (isRefusal(slot)) throw new Error(`slot not allocated: ${JSON.stringify(slot)}`);
		const record = leaseRecordPath(scratch.dir, slot);
		expect(tryWithGates([resolved], () => "ran")).toBe("ran");

		const holder = spawnNsChild(`
const lease = nsNative.journalNsNative().openLease(${JSON.stringify(record)}, "omp-ns-test-lease");
say(lease.tryLock() ? "held" : "busy");
await waitLine();
lease.close();`);
		try {
			expect(await holder.next()).toBe("held");
			const lines = allocationLines(scratch.dir);
			const slotsDir = path.join(scratch.dir, NS_DIR, "slots");

			fs.unlinkSync(record);
			expect(tryWithGates([resolved], () => "ran")).toMatchObject({
				kind: "lock-domain-unavailable",
				dir: scratch.dir,
			});
			expect(allocationLines(scratch.dir)).toEqual(lines);
			expect(fs.readdirSync(slotsDir)).toEqual([]);

			fs.writeFileSync(record, "");
			expect(tryWithGates([resolved], () => "ran")).toMatchObject({
				kind: "lock-domain-unavailable",
				dir: scratch.dir,
			});
			expect(allocationLines(scratch.dir)).toEqual(lines);
			expect(fs.readdirSync(slotsDir)).toEqual([path.basename(record)]);
		} finally {
			holder.send("done");
			expect(await holder.finish()).toBe(0);
		}
	});

	it("a registry copied from another directory is refused", () => {
		const other = scratch.domain("other").dir;
		const before = family(path.join(other, "x.jsonl"));
		fs.copyFileSync(path.join(scratch.dir, NS_DIR, "registry"), path.join(other, NS_DIR, "registry"));
		expect(resolveFamily(path.join(other, "x.jsonl"), "mutate")).toMatchObject({
			kind: "lock-domain-unavailable",
			dir: other,
		});
		expect(inspectDirectory(other)).toMatchObject({ dir: other, problem: expect.any(String) });
		expect(tryWithGates([before], () => "ran")).toMatchObject({ kind: "lock-domain-unavailable", dir: other });
		// Control: the directory the registry belongs to is unaffected.
		expect(tryWithGates([family(path.join(scratch.dir, "x.jsonl"))], () => "ran")).toBe("ran");
	});

	it("refuses a directory whose gate primitive reports ENOLCK or EOPNOTSUPP", () => {
		const resolved = family(path.join(scratch.dir, "a.jsonl"));
		const listing = () => [fs.readdirSync(scratch.dir), fs.readdirSync(path.join(scratch.dir, NS_DIR))];
		const before = listing();
		for (const code of ["ENOLCK", "EOPNOTSUPP"]) {
			const seam = failGatePrimitive(code);
			try {
				let ran = false;
				const result = tryWithGates([resolved], () => {
					ran = true;
					fs.writeFileSync(path.join(scratch.dir, "a.jsonl"), "{}\n");
				});
				expect(result).toEqual({ kind: "unsupported", path: scratch.dir, reason: expect.stringContaining(code) });
				expect(ran).toBe(false);
				expect(listing()).toEqual(before);

				const fresh = path.join(scratch.root, `fresh-${code}`);
				expect(createInitializedDirectory(fresh, "sessions")).toEqual({
					kind: "unsupported",
					path: fresh,
					reason: expect.stringContaining(code),
				});
				expect(fs.existsSync(path.join(fresh, NS_DIR))).toBe(false);
			} finally {
				seam.restore();
			}
		}
		// Control: the real primitive takes the gate.
		expect(tryWithGates([resolved], () => "ran")).toBe("ran");
	});

	it("reads only the allocation log's new tail after the first gate", () => {
		appendBulkAllocations(scratch.dir, 10_000);
		const logBytes = fs.statSync(path.join(scratch.dir, NS_DIR, "allocations")).size;
		const resolved = family(path.join(scratch.dir, "a.jsonl"));
		const reads = countMetadataReads();
		try {
			expect(tryWithGates([resolved], () => "ran")).toBe("ran");
			expect(reads.bytes()).toBe(logBytes);

			// Another process allocates one slot; this process then reads only that line.
			const allocated = runNsChildSync(`
const fam = ns.resolveFamily(${JSON.stringify(path.join(scratch.dir, "b.jsonl"))}, "mutate");
say(ns.tryWithGates([fam], gates => nsRecord.allocateSlot(nsGates.domainUnderGate(gates, fam), fam.slotKey)));`);
			expect(allocated).toMatchObject([{ seq: 10_001, slotKey: "b.jsonl" }]);
			reads.reset();
			const other = family(path.join(scratch.dir, "b.jsonl"));
			const seenSlot = tryWithGates([resolved, other], gates => domainUnderGate(gates, other).slots.get("b.jsonl"));
			expect(seenSlot).toMatchObject({ seq: 10_001, slotKey: "b.jsonl" });
			expect(reads.bytes()).toBeGreaterThan(0);
			expect(reads.bytes()).toBeLessThan(4096);
		} finally {
			reads.restore();
		}
	});

	it("a commit body that returns a promise throws a usage error and the gate is released", () => {
		const resolved = family(path.join(scratch.dir, "a.jsonl"));
		expect(() => tryWithGates([resolved], async () => "late")).toThrow(JournalNsUsageError);
		expect(childTriesGate(path.join(scratch.dir, "a.jsonl"))).toEqual(["ran"]);
		expect(tryWithGates([resolved], () => "ran")).toBe("ran");
	});

	it("nested tryWithGates throws a usage error", () => {
		const outer = family(path.join(scratch.dir, "a.jsonl"));
		const inner = family(path.join(scratch.domain("other").dir, "b.jsonl"));
		let token: GateToken | undefined;
		expect(() =>
			tryWithGates([outer], gates => {
				token = gates;
				expect(gateCovers(gates, outer)).toBe(true);
				expect(gateCovers(gates, inner)).toBe(false);
				return tryWithGates([inner], () => "inner");
			}),
		).toThrow(JournalNsUsageError);
		// The token is dead once its commit ends, and both gates are free.
		expect(gateCovers(token!, outer)).toBe(false);
		expect(tryWithGates([outer, inner], () => "ran")).toBe("ran");
	});

	it("a directory ref gates an empty directory", () => {
		const empty = scratch.domain("empty").dir;
		const ref = directoryRef(empty);
		const stat = fs.statSync(empty, { bigint: true });
		expect(ref).toEqual({
			__brand: "DirectoryRef",
			path: empty,
			dirIdentity: { volume: String(stat.dev), fileId: String(stat.ino) },
			gateOnly: false,
		});
		expect(tryWithGates([ref], gates => gateCovers(gates, ref))).toBe(true);
		// While this process holds the directory's own gate, another process is busy on it.
		const seen = tryWithGates([ref], () =>
			runNsChildSync(`
const ref = ns.resolveDirectory(${JSON.stringify(empty)}, "mutate");
say(ns.isRefusal(ref) ? ref : ns.tryWithGates([ref], () => "ran"));`),
		);
		expect(seen).toEqual([{ kind: "busy", path: empty }]);
		expect(tryWithGates([ref], () => "ran")).toBe("ran");
	});

	it("an uninitialized ordinary subdirectory under a ready domain resolves gate-only", () => {
		const sub = path.join(scratch.dir, "a", "tools");
		fs.mkdirSync(sub, { recursive: true });
		fs.writeFileSync(path.join(sub, "0.bash.log"), "output");
		const ref = directoryRef(sub);
		expect(ref).toMatchObject({ __brand: "DirectoryRef", path: sub, gateOnly: true });
		expect(inspectDirectory(sub)).toMatchObject({ state: "uninitialized" });
		// It is a gate target: this process holds it, another process is busy on it.
		const seen = tryWithGates([ref], gates => {
			expect(gateCovers(gates, ref)).toBe(true);
			// A gate-only directory holds no domain: no primitive allocates, publishes or stages there.
			expect(() => domainUnderGate(gates, ref)).toThrow(JournalNsUsageError);
			return runNsChildSync(`
const ref = ns.resolveDirectory(${JSON.stringify(sub)}, "mutate");
say(ns.isRefusal(ref) ? ref : ns.tryWithGates([ref], () => "ran"));`);
		});
		expect(seen).toEqual([{ kind: "busy", path: sub }]);
		// A family in it does not resolve for mutation.
		expect(resolveFamily(path.join(sub, "a.jsonl"), "mutate")).toMatchObject({
			kind: "lock-domain-unavailable",
			dir: sub,
		});
	});

	it("an uninitialized directory holding a journal-family name, or with no ready ancestor, refuses for mutate", () => {
		const holding = path.join(scratch.dir, "holding");
		fs.mkdirSync(holding);
		fs.writeFileSync(path.join(holding, "child.jsonl"), "{}\n");
		expect(resolveDirectory(holding, "mutate")).toEqual({
			kind: "lock-domain-unavailable",
			dir: holding,
			reason: "the uninitialized directory holds the protected entry child.jsonl",
			rerun: `omp session init-file-storage --apply --session-dir ${holding}`,
		});
		const plain = path.join(scratch.root, "plain");
		fs.mkdirSync(plain);
		expect(resolveDirectory(plain, "mutate")).toEqual({
			kind: "lock-domain-unavailable",
			dir: plain,
			reason: "the directory is uninitialized",
			rerun: `omp session init-file-storage --apply --session-dir ${plain}`,
		});
		expect(resolveDirectory(plain, "read")).toMatchObject({ __brand: "DirectoryRef", path: plain, gateOnly: false });
	});

	it("a protected entry added to a gate-only directory after resolution makes tryWithGates refuse and the commit never runs", () => {
		const sub = path.join(scratch.dir, "a");
		fs.mkdirSync(sub);
		const ref = directoryRef(sub);
		expect(ref.gateOnly).toBe(true);
		fs.writeFileSync(path.join(sub, "late.jsonl"), "{}\n");
		let ran = false;
		expect(
			tryWithGates([ref], () => {
				ran = true;
			}),
		).toEqual({
			kind: "lock-domain-unavailable",
			dir: sub,
			reason: "the gate-only directory now holds the protected entry late.jsonl",
			rerun: `omp session init-file-storage --apply --session-dir ${sub}`,
		});
		expect(ran).toBe(false);
		// The gate was released: the same directory's own gate is free for another target.
		fs.unlinkSync(path.join(sub, "late.jsonl"));
		expect(tryWithGates([ref], () => "ran")).toBe("ran");
	});

	it("a gate-only directory that cannot be listed at resolution names the error", () => {
		const sub = path.join(scratch.dir, "a");
		fs.mkdirSync(sub);
		const seam = failListing(sub, () => true);
		let resolved: unknown;
		try {
			resolved = resolveDirectory(sub, "mutate");
		} finally {
			seam.restore();
		}
		expect({ faults: seam.faults(), resolved }).toEqual({
			faults: 1,
			resolved: {
				kind: "lock-domain-unavailable",
				dir: sub,
				reason: `the directory cannot be listed (io at ${sub}: EIO the fixture's listing failed)`,
				rerun: `omp session init-file-storage --apply --session-dir ${sub}`,
			},
		});
	});

	it("a gate-only directory that cannot be listed at its recheck names the error and the commit never runs", () => {
		const sub = path.join(scratch.dir, "a");
		fs.mkdirSync(sub);
		const ref = directoryRef(sub);
		expect(ref.gateOnly).toBe(true);
		let armed = false;
		__setJournalNsHooksForTests({
			gatedStep: step => {
				if (step === "gate-only-recheck") armed = true;
			},
		});
		const seam = failListing(sub, () => armed);
		let ran = false;
		let result: unknown;
		try {
			result = tryWithGates([ref], () => {
				ran = true;
			});
		} finally {
			seam.restore();
			__setJournalNsHooksForTests(undefined);
		}
		expect({ faults: seam.faults(), ran, result }).toEqual({
			faults: 1,
			ran: false,
			result: {
				kind: "lock-domain-unavailable",
				dir: sub,
				reason: `the gate-only directory cannot be listed (io at ${sub}: EIO the fixture's listing failed)`,
				rerun: `omp session init-file-storage --apply --session-dir ${sub}`,
			},
		});
	});

	it("the gate-only recheck runs after the ready views, against the gated ancestor view", () => {
		// Gates are taken in identity order (volume, then file ID). The gate-only directory must sort before its
		// ancestor, so that a recheck inside the per-directory loop would run before the ancestor's view. The row needs
		// a pair of a plain directory and a ready domain whose identities sort that way, so that the plain one can move
		// under the domain and keep its identity. Which pairs do is the host's own answer: many POSIX file systems hand
		// out inodes in creation order, while NTFS hands out file IDs from free records in no order a row can rely on.
		// So the row makes plain directories and domains in turn and tries every pair of them.
		const sortsBefore = (a: string, b: string): boolean => {
			const [first, second] = [fs.statSync(a, { bigint: true }), fs.statSync(b, { bigint: true })];
			return first.dev !== second.dev ? first.dev < second.dev : first.ino < second.ino;
		};
		const plain: string[] = [];
		const domains: string[] = [];
		let pair: { readonly ancestor: string; readonly moved: string } | undefined;
		for (let n = 0; n < 8 && !pair; n++) {
			const made = path.join(scratch.root, `plain-${n}`);
			fs.mkdirSync(made);
			plain.push(made);
			domains.push(scratch.domain(`ancestor-${n}`).dir);
			pair = domains
				.flatMap(ancestor => plain.map(moved => ({ ancestor, moved })))
				.find(({ ancestor, moved }) => sortsBefore(moved, ancestor));
		}
		if (!pair) {
			throw new Error(`no plain directory of ${plain.length} sorts before any domain of ${domains.length}`);
		}
		const { ancestor } = pair;
		const sub = path.join(ancestor, "tools");
		fs.renameSync(pair.moved, sub);
		// Setup: the move kept the identity, so the gate-only directory still sorts first.
		expect(sortsBefore(sub, ancestor)).toBe(true);
		fs.writeFileSync(path.join(sub, "0.bash.log"), "output");
		const gateOnly = directoryRef(sub);
		const ancestorRef = directoryRef(ancestor);
		expect([gateOnly.gateOnly, ancestorRef.gateOnly]).toEqual([true, false]);
		const trace = withGateTrace(steps =>
			tryWithGates([ancestorRef, gateOnly], () => {
				steps.push("body");
				return "ran";
			}),
		);
		expect(trace.value).toBe("ran");
		expect(trace.steps).toEqual([`view ${ancestor}`, `gate-only-recheck ${sub}`, "body"]);
		expect(trace.ungated.filter(dir => dir === ancestor)).toEqual([]);
	});

	it("a gate-only ref alone still rechecks with an ungated read of its ancestor and runs the body", () => {
		const sub = path.join(scratch.dir, "tools");
		fs.mkdirSync(sub);
		const gateOnly = directoryRef(sub);
		const trace = withGateTrace(steps =>
			tryWithGates([gateOnly], () => {
				steps.push("body");
				return "ran";
			}),
		);
		expect(trace.value).toBe("ran");
		expect(trace.steps).toEqual([`gate-only-recheck ${sub}`, "body"]);
		expect(trace.ungated.filter(dir => dir === scratch.dir)).toEqual([scratch.dir]);
	});

	it("a directory ref and a family of the same directory take one gate", () => {
		const alias = path.join(scratch.root, "alias");
		fs.symlinkSync(scratch.dir, alias);
		const ref = directoryRef(alias);
		const fam = family(path.join(scratch.dir, "a.jsonl"));
		const locks = countGateLocks();
		try {
			expect(tryWithGates([ref, fam], gates => gateCovers(gates, ref) && gateCovers(gates, fam))).toBe(true);
			expect(locks.calls()).toBe(1);
		} finally {
			locks.restore();
		}
	});

	it("a directory ref inside .omp-ns refuses protected", () => {
		for (const inside of [path.join(scratch.dir, NS_DIR), path.join(scratch.dir, NS_DIR, "slots")]) {
			expect(resolveDirectory(inside, "mutate")).toEqual({ kind: "protected", path: inside, entry: "ns-metadata" });
		}
	});

	it("resolveFamily mutate returns a ref for every entry kind of a ready directory", () => {
		const entries: [string, string][] = [
			["a.jsonl", "journal"],
			["a.jsonl.gz", "archive"],
			["a.jsonl.spend", "spend"],
			["a.jsonl.gz.spend", "archive-spend"],
			["a.jsonl.1234567890123456789.bak", "rewrite-backup"],
			["a.jsonl.uncopied", "uncopied-mark"],
			["a.jsonl.tombstone", "lifecycle-mark"],
			["uncopied-0a1b2c3d.jsonl", "derived-mark"],
			[".a.jsonl.123.tmp", "legacy-stage"],
			[".a.jsonl.lock", "compat-lock"],
			["notes.txt", "ordinary"],
		];
		for (const [name] of entries) fs.writeFileSync(path.join(scratch.dir, name), "x");
		fs.mkdirSync(path.join(scratch.dir, "a"));
		entries.push(["a", "artifact-dir"]);
		for (const [name, kind] of entries) {
			const resolved = resolveFamily(path.join(scratch.dir, name), "mutate");
			expect({ name, resolved }).toMatchObject({ name, resolved: { __brand: "FamilyRef", entry: kind } });
		}
	});

	it("the running commit's token is the ambient token of its call stack, and none outside a commit", () => {
		const fam = family(path.join(scratch.dir, "a.jsonl"));
		expect(ambientGateToken()).toBeUndefined();
		const same = tryWithGates([fam], gates => ambientGateToken() === gates);
		expect(same).toBe(true);
		expect(ambientGateToken()).toBeUndefined();
		expect(() =>
			tryWithGates([fam], () => {
				throw new Error("body failed");
			}),
		).toThrow("body failed");
		expect(ambientGateToken()).toBeUndefined();
	});
});
