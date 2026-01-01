import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { LOCAL_ROOT_DIR } from "../../../src/session/artifacts-dir-entries";
import * as ns from "../../../src/session/journal-ns";
import { allocateSlot } from "../../../src/session/journal-ns/decision-record";
import { domainUnderGate } from "../../../src/session/journal-ns/gates";
import {
	mutableFamily,
	publishJournal,
	reserved,
	sealedStage,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

/** The refusal of every primitive at or under a local root. */
function insideUnit(file: string): ns.NsRefusal {
	return { kind: "protected", path: file, entry: "local-root" };
}

/** One first publication of a journal at `file` through `publishAbsent`: the receipt or the refusal. */
function publishAttempt(file: string): unknown {
	const family = mutableFamily(file);
	const sessionId = randomUUID();
	const reservation = reserved(sessionId);
	const sealed = sealedStage(family, sessionHeader(sessionId));
	try {
		return ns.tryWithGates([family], gates =>
			ns.publishAbsent(gates, family, sealed, { kind: "journal", sessionId, reservation, reason: "create" }),
		);
	} finally {
		ns.releaseStage(sealed);
		reservation.release();
	}
}

/** Every path under `dir`, relative to it, listed without following a link. */
function namesWithoutFollowing(dir: string): string[] {
	const names: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		names.push(entry.name);
		if (!entry.isDirectory()) continue;
		for (const inner of namesWithoutFollowing(path.join(dir, entry.name))) {
			names.push(path.join(entry.name, inner));
		}
	}
	return names.sort();
}

/** Rewrite `dir`'s registry with another name policy (a folding directory on a volume that does not fold). */
function setNamePolicy(dir: string, namePolicy: "exact" | "ascii-fold"): void {
	const file = path.join(dir, ns.NS_DIR, "registry");
	const registry = JSON.parse(fs.readFileSync(file, "utf8"));
	fs.writeFileSync(file, `${JSON.stringify({ ...registry, namePolicy })}\n`);
}

/**
 * The mode a host keeps for the POSIX mode `posix`. Windows has one read-only attribute in place of POSIX modes, which
 * Node reports as 0o444 where the owner cannot write and 0o666 where it can.
 */
function hostMode(posix: number): number {
	if (process.platform !== "win32") return posix;
	return (posix & 0o200) === 0 ? 0o444 : 0o666;
}

const VACANT_STEM_REASON = "the artifact directory of a vacant stem holds protected descendants";

describe("journal-ns local root", () => {
	let scratch: TmpDomain;

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		scratch.remove();
	});

	it("a real local directory in an artifact directory is one local-root unit", () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		// The archive owner is a legacy file: the rule asks only that a journal or archive of the stem be present.
		fs.writeFileSync(path.join(dir, "r.jsonl.gz"), "legacy archive");
		for (const owner of ["s", "r"]) {
			const artifact = path.join(dir, owner);
			const unit = path.join(artifact, "local");
			fs.mkdirSync(path.join(unit, "notes"), { recursive: true });
			fs.writeFileSync(path.join(unit, "notes.jsonl"), "{}\n");
			expect(ns.classifyEntry(artifact, "local")).toEqual({ kind: "local-root" });
			const inside = path.join(unit, "notes.jsonl");
			expect(ns.classifyEntry(unit, "notes.jsonl")).toEqual(insideUnit(inside));
			expect(ns.resolveFamily(inside, "read")).toEqual(insideUnit(inside));
			expect(ns.resolveFamily(inside, "mutate")).toEqual(insideUnit(inside));
			expect(ns.resolveFamily(path.join(unit, "notes", "deep.jsonl"), "read")).toEqual(
				insideUnit(path.join(unit, "notes", "deep.jsonl")),
			);
			expect(ns.resolveDirectory(unit, "mutate")).toEqual(insideUnit(unit));
			expect(ns.resolveDirectory(unit, "read")).toEqual(insideUnit(unit));
			const created = path.join(unit, "a");
			expect(ns.createInitializedDirectory(created, "sessions")).toEqual(insideUnit(created));
			expect(fs.existsSync(created)).toBe(false);
		}

		// Control: a `local` directory in a directory that is not an artifact directory classifies and resolves as today.
		const lone = path.join(dir, "local");
		fs.mkdirSync(lone);
		fs.writeFileSync(path.join(lone, "notes.txt"), "notes");
		expect(ns.classifyEntry(dir, "local")).toEqual({ kind: "ordinary" });
		expect(ns.classifyEntry(lone, "notes.jsonl")).toEqual({ kind: "journal", stem: "notes" });
		expect(ns.resolveFamily(path.join(lone, "notes.jsonl"), "read")).toMatchObject({ entry: "journal" });
		expect(ns.resolveDirectory(lone, "mutate")).toMatchObject({
			__brand: "DirectoryRef",
			path: lone,
			gateOnly: true,
		});

		// Control: another folder of the artifact directory classifies and resolves as today.
		const other = path.join(dir, "s", "other");
		fs.mkdirSync(other);
		fs.writeFileSync(path.join(other, "notes.txt"), "notes");
		expect(ns.classifyEntry(path.join(dir, "s"), "other")).toEqual({ kind: "ordinary" });
		expect(ns.classifyEntry(other, "notes.jsonl")).toEqual({ kind: "journal", stem: "notes" });
		expect(ns.resolveFamily(path.join(other, "notes.jsonl"), "read")).toMatchObject({ entry: "journal" });
		expect(ns.resolveDirectory(other, "mutate")).toMatchObject({
			__brand: "DirectoryRef",
			path: other,
			gateOnly: true,
		});

		// Control: a link named `local` in an artifact directory classifies as today.
		publishJournal(path.join(dir, "q.jsonl"), randomUUID());
		const referent = path.join(dir, "q", "real");
		fs.mkdirSync(referent, { recursive: true });
		fs.symlinkSync(referent, path.join(dir, "q", "local"), "dir");
		expect(ns.classifyEntry(path.join(dir, "q"), "local")).toEqual({ kind: "ordinary" });
		expect(ns.classifyEntry(path.join(dir, "q", "local"), "notes.jsonl")).toEqual({ kind: "journal", stem: "notes" });

		expect(ns.LOCAL_ROOT_FOLDER).toBe(LOCAL_ROOT_DIR);
	});

	it("publishAbsent refuses a target inside a local root, also through a stale ref", () => {
		const dir = scratch.dir;
		const artifact = path.join(dir, "s");
		fs.mkdirSync(artifact);
		const unit = path.join(artifact, "local");
		expect(ns.createInitializedDirectory(unit, "sessions")).toMatchObject({ state: "ready" });
		// Resolved and staged while `s` has no owner, so `local` is not yet a local root.
		const target = path.join(unit, "x.jsonl");
		const family = mutableFamily(target);
		const sessionId = randomUUID();
		const reservation = reserved(sessionId);
		const sealed = sealedStage(family, sessionHeader(sessionId));
		try {
			// The owner appears as a legacy file, written directly (no publication).
			fs.writeFileSync(path.join(dir, "s.jsonl"), sessionHeader(randomUUID()));
			expect(
				ns.tryWithGates([family], gates =>
					ns.publishAbsent(gates, family, sealed, { kind: "journal", sessionId, reservation, reason: "create" }),
				),
			).toEqual(insideUnit(target));
			expect(fs.existsSync(target)).toBe(false);
		} finally {
			ns.releaseStage(sealed);
			reservation.release();
		}
	});

	it("checkLocalRootUnit refuses a boundary or a hard link inside the unit", () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		const unit = path.join(dir, "s", "local");
		fs.mkdirSync(path.join(unit, "a", "b"), { recursive: true });
		fs.writeFileSync(path.join(unit, "notes.md"), "notes");
		// A note named like a journal is a note: nothing inside the unit is classified.
		fs.writeFileSync(path.join(unit, "a", "b", "worker.jsonl"), "{}\n");
		expect(ns.checkLocalRootUnit(unit)).toBeUndefined();

		const boundary = path.join(unit, "a", "b", ns.NS_DIR);
		fs.mkdirSync(boundary);
		expect(ns.checkLocalRootUnit(unit)).toEqual({
			kind: "needs-recovery",
			path: unit,
			reason: "the local root holds a namespace boundary",
			evidence: [boundary],
		});
		fs.rmdirSync(boundary);

		const folded = path.join(unit, "a", ".OMP-NS");
		fs.writeFileSync(folded, "");
		expect(ns.checkLocalRootUnit(unit)).toEqual({
			kind: "needs-recovery",
			path: unit,
			reason: "the local root holds a namespace boundary",
			evidence: [folded],
		});
		fs.unlinkSync(folded);

		const linked = path.join(unit, "a", "linked.md");
		fs.writeFileSync(linked, "shared");
		fs.linkSync(linked, path.join(dir, "s", "outside.md"));
		expect(ns.checkLocalRootUnit(unit)).toEqual({
			kind: "needs-recovery",
			path: unit,
			reason: "the local root holds a hard-linked entry",
			evidence: [linked],
		});
		fs.unlinkSync(path.join(dir, "s", "outside.md"));
		expect(ns.checkLocalRootUnit(unit)).toBeUndefined();
	});

	it("a legacy local-stem child or allocation slot claims the local root unit", () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		const unit = path.join(dir, "s", "local");
		fs.mkdirSync(unit, { recursive: true });
		fs.writeFileSync(path.join(unit, "notes.md"), "notes");
		expect(ns.checkLocalRootUnit(unit)).toBeUndefined();
		const legacy = path.join(dir, "s", "local.jsonl");
		const legacyBytes = sessionHeader(randomUUID());
		fs.writeFileSync(legacy, legacyBytes);
		expect(ns.checkLocalRootUnit(unit)).toEqual({
			kind: "needs-recovery",
			path: unit,
			reason: "a legacy local-stem entry claims the local root",
			evidence: [legacy],
		});
		// Both the unit and the child stay as they were.
		expect(fs.readdirSync(unit)).toEqual(["notes.md"]);
		expect(fs.readFileSync(legacy, "utf8")).toBe(legacyBytes);

		// An allocation slot `local.jsonl` with no file claims the unit too: read from the log outside every commit, and
		// from the view the commit's token holds inside one.
		publishJournal(path.join(dir, "p.jsonl"), randomUUID());
		const artifact = path.join(dir, "p");
		expect(ns.createInitializedDirectory(artifact, "sessions")).toMatchObject({ state: "ready" });
		const slotted = path.join(artifact, "local");
		fs.mkdirSync(slotted);
		fs.writeFileSync(path.join(slotted, "notes.md"), "notes");
		expect(ns.checkLocalRootUnit(slotted)).toBeUndefined();
		const sibling = mutableFamily(path.join(artifact, "other.jsonl"));
		const slot = ns.tryWithGates([sibling], gates => allocateSlot(domainUnderGate(gates, sibling), "local.jsonl"));
		expect(ns.isRefusal(slot)).toBe(false);
		const claimed: ns.NsRefusal = {
			kind: "needs-recovery",
			path: slotted,
			reason: "a local-stem allocation slot claims the local root",
			evidence: [path.join(artifact, "local.jsonl")],
		};
		expect(ns.checkLocalRootUnit(slotted)).toEqual(claimed);
		expect(ns.tryWithGates([sibling], () => ns.checkLocalRootUnit(slotted))).toEqual(claimed);
		expect(fs.existsSync(path.join(artifact, "local.jsonl"))).toBe(false);
		expect(fs.readdirSync(slotted)).toEqual(["notes.md"]);
	});

	it("checkLocalRootUnit and the unit copy never follow a link", () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		const unit = path.join(dir, "s", "local");
		fs.mkdirSync(unit, { recursive: true });
		fs.writeFileSync(path.join(unit, "notes.md"), "notes");
		const peer = scratch.domain("peer").dir;
		const peerNs = path.join(peer, ns.NS_DIR);
		fs.symlinkSync(peerNs, path.join(unit, "saved"), "dir");
		// A link to the peer directory itself: a scan that followed it would meet the peer's `.omp-ns` by name.
		fs.symlinkSync(peer, path.join(unit, "peer"), "dir");
		const peerBefore = namesWithoutFollowing(peerNs);

		expect(ns.checkLocalRootUnit(unit)).toBeUndefined();
		const copy = path.join(scratch.root, "copy");
		expect(ns.copyLocalRootUnit(unit, copy)).toBeUndefined();
		expect(fs.lstatSync(path.join(copy, "saved")).isSymbolicLink()).toBe(true);
		expect(fs.readlinkSync(path.join(copy, "saved"))).toBe(peerNs);
		expect(fs.lstatSync(path.join(copy, "peer")).isSymbolicLink()).toBe(true);
		expect(fs.readlinkSync(path.join(copy, "peer"))).toBe(peer);
		expect(fs.readFileSync(path.join(copy, "notes.md"), "utf8")).toBe("notes");
		// No namespace record appears under the destination, and the link targets are untouched.
		expect(namesWithoutFollowing(copy)).toEqual(["notes.md", "peer", "saved"]);
		expect(namesWithoutFollowing(peerNs)).toEqual(peerBefore);
	});

	it("a local-stem name cannot be published under a ready ancestor", () => {
		const dir = scratch.dir;
		const artifact = path.join(dir, "s");
		expect(ns.createInitializedDirectory(artifact, "sessions")).toMatchObject({ state: "ready" });
		const journalName = path.join(artifact, "local.jsonl");
		const archiveName = path.join(artifact, "Local.jsonl.gz");
		expect(ns.resolveFamily(journalName, "mutate")).toEqual({
			kind: "protected",
			path: journalName,
			entry: "journal",
		});
		expect(ns.resolveFamily(archiveName, "mutate")).toEqual({
			kind: "protected",
			path: archiveName,
			entry: "archive",
		});

		// A "read" ref reaches publishAbsent, which refuses under the gates.
		const readRef = ns.resolveFamily(journalName, "read");
		if (ns.isRefusal(readRef)) throw new Error(`no read ref: ${JSON.stringify(readRef)}`);
		const sessionId = randomUUID();
		const reservation = reserved(sessionId);
		const sealed = sealedStage(readRef, sessionHeader(sessionId));
		try {
			expect(
				ns.tryWithGates([readRef], gates =>
					ns.publishAbsent(gates, readRef, sealed, { kind: "journal", sessionId, reservation, reason: "create" }),
				),
			).toEqual({ kind: "protected", path: journalName, entry: "journal" });
		} finally {
			ns.releaseStage(sealed);
			reservation.release();
		}
		expect(fs.existsSync(journalName)).toBe(false);

		// A legacy child of that family present: that child needs recovery.
		fs.writeFileSync(journalName, sessionHeader(randomUUID()));
		const claimed: ns.NsRefusal = {
			kind: "needs-recovery",
			path: journalName,
			reason: "a legacy local-stem entry of this directory claims its local:// folder",
			evidence: [journalName],
		};
		expect(ns.resolveFamily(journalName, "mutate")).toEqual(claimed);
		expect(ns.resolveFamily(archiveName, "mutate")).toEqual({
			kind: "needs-recovery",
			path: archiveName,
			reason: "a legacy local-stem entry of this directory claims its local:// folder",
			evidence: [journalName],
		});

		// Control: a standalone local.jsonl in a ready directory with no ready ancestor publishes.
		expect(publishJournal(path.join(dir, "local.jsonl"), randomUUID())).toMatchObject({
			path: path.join(dir, "local.jsonl"),
		});
	});

	it("the vacant-stem check treats the prospective local root as one unit", () => {
		const dir = scratch.dir;
		fs.mkdirSync(path.join(dir, "t", "local"), { recursive: true });
		fs.writeFileSync(path.join(dir, "t", "local", "notes.jsonl"), "{}\n");
		expect(publishAttempt(path.join(dir, "t.jsonl"))).toMatchObject({ path: path.join(dir, "t.jsonl") });

		// Controls, each at a vacant stem of its own.
		fs.mkdirSync(path.join(dir, "u"));
		fs.writeFileSync(path.join(dir, "u", "kid.jsonl"), "{}\n");
		expect(publishAttempt(path.join(dir, "u.jsonl"))).toEqual({
			kind: "needs-recovery",
			path: path.join(dir, "u"),
			reason: VACANT_STEM_REASON,
			evidence: [path.join(dir, "u", "kid.jsonl")],
		});

		const boundary = path.join(dir, "v", "local", "a", ns.NS_DIR);
		fs.mkdirSync(boundary, { recursive: true });
		expect(publishAttempt(path.join(dir, "v.jsonl"))).toEqual({
			kind: "needs-recovery",
			path: path.join(dir, "v", "local"),
			reason: "the local root holds a namespace boundary",
			evidence: [boundary],
		});

		const shared = path.join(dir, "w", "local", "shared.md");
		fs.mkdirSync(path.dirname(shared), { recursive: true });
		fs.writeFileSync(shared, "shared");
		fs.linkSync(shared, path.join(dir, "w-outside.md"));
		expect(publishAttempt(path.join(dir, "w.jsonl"))).toEqual({
			kind: "needs-recovery",
			path: path.join(dir, "w", "local"),
			reason: "the local root holds a hard-linked entry",
			evidence: [shared],
		});

		const folded = path.join(dir, "x", "kid", "KID.JSONL");
		fs.mkdirSync(path.dirname(folded), { recursive: true });
		fs.writeFileSync(folded, "{}\n");
		expect(publishAttempt(path.join(dir, "x.jsonl"))).toEqual({
			kind: "needs-recovery",
			path: path.join(dir, "x"),
			reason: VACANT_STEM_REASON,
			evidence: [folded],
		});
		for (const stem of ["u", "v", "w", "x"]) expect(fs.existsSync(path.join(dir, `${stem}.jsonl`))).toBe(false);
	});

	it("the prospective local root takes the artifact directory's own name policy", () => {
		const folding = scratch.domain("folding").dir;
		setNamePolicy(folding, "ascii-fold");
		// `a` is uninitialized (no registry): its names are exact, so `LOCAL` is not its local root.
		const worker = path.join(folding, "a", "LOCAL", "worker.jsonl");
		fs.mkdirSync(path.dirname(worker), { recursive: true });
		fs.writeFileSync(worker, "{}\n");
		expect(publishAttempt(path.join(folding, "a.jsonl"))).toEqual({
			kind: "needs-recovery",
			path: path.join(folding, "a"),
			reason: VACANT_STEM_REASON,
			evidence: [worker],
		});
		expect(fs.existsSync(path.join(folding, "a.jsonl"))).toBe(false);

		fs.mkdirSync(path.join(folding, "b", "local"), { recursive: true });
		fs.writeFileSync(path.join(folding, "b", "local", "notes.jsonl"), "{}\n");
		expect(publishAttempt(path.join(folding, "b.jsonl"))).toMatchObject({ path: path.join(folding, "b.jsonl") });
	});

	it("createInitializedDirectory refuses the local root itself when its owner is present", () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		fs.mkdirSync(path.join(dir, "s"));
		const unit = path.join(dir, "s", "local");
		expect(ns.createInitializedDirectory(unit, "export")).toEqual(insideUnit(unit));
		expect(fs.existsSync(unit)).toBe(false);

		// Controls: a holder with no owner takes a domain at local; a directory under a local root is refused.
		fs.mkdirSync(path.join(dir, "t"));
		expect(ns.createInitializedDirectory(path.join(dir, "t", "local"), "export")).toMatchObject({ state: "ready" });
		fs.mkdirSync(unit);
		const under = path.join(unit, "a");
		expect(ns.createInitializedDirectory(under, "export")).toEqual(insideUnit(under));
		expect(fs.existsSync(under)).toBe(false);
	});

	it("initializeExistingDirectory refuses a local root and writes no boundary inside it", async () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		const unit = path.join(dir, "s", "local");
		fs.mkdirSync(unit, { recursive: true });
		fs.writeFileSync(path.join(unit, "notes.jsonl"), "{}\n");
		expect(ns.classifyEntry(path.join(dir, "s"), "local")).toEqual({ kind: "local-root" });
		const migration = ns.acquireOfflineMigration();
		if (ns.isRefusal(migration)) throw new Error(`setup: ${JSON.stringify(migration)}`);
		let report: unknown;
		try {
			report = await ns.initializeExistingDirectory(unit, "sessions", migration);
		} finally {
			migration.release();
		}
		expect(report).toEqual(insideUnit(unit));
		expect(fs.existsSync(path.join(unit, ns.NS_DIR))).toBe(false);
	});

	it("gate-only resolution and its recheck see a local root in an uninitialized artifact directory", () => {
		const dir = scratch.dir;
		const artifact = path.join(dir, "s");
		fs.mkdirSync(path.join(artifact, "local"), { recursive: true });
		// No owner yet: the holder is gate-only.
		const ref = ns.resolveDirectory(artifact, "mutate");
		if (ns.isRefusal(ref)) throw new Error(`setup: ${JSON.stringify(ref)}`);
		expect(ref.gateOnly).toBe(true);
		// The owner appears as a legacy file: the recheck under the gate refuses and the body never runs.
		fs.writeFileSync(path.join(dir, "s.jsonl"), sessionHeader(randomUUID()));
		expect(ns.classifyEntry(artifact, "local")).toEqual({ kind: "local-root" });
		let ran = false;
		const result = ns.tryWithGates([ref], () => {
			ran = true;
			return "ran";
		});
		expect(ran).toBe(false);
		expect(result).toMatchObject({ kind: "lock-domain-unavailable", dir: artifact });
		// A fresh resolution refuses too.
		fs.writeFileSync(path.join(artifact, "local", "notes.md"), "notes");
		expect(ns.resolveDirectory(artifact, "mutate")).toMatchObject({ kind: "lock-domain-unavailable", dir: artifact });

		// Control: a local directory whose holder has no owner leaves the holder gate-only.
		const holder = path.join(dir, "t");
		fs.mkdirSync(path.join(holder, "local"), { recursive: true });
		const free = ns.resolveDirectory(holder, "mutate");
		expect(free).toMatchObject({ __brand: "DirectoryRef", gateOnly: true });
		expect(ns.tryWithGates([free as ns.DirectoryRef], () => "ran")).toBe("ran");
	});

	it("a read-only directory inside the unit copies whole and keeps its mode", () => {
		if (process.getuid?.() === 0) throw new Error("UNKNOWN: running as root, directory modes are not enforced");
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		const unit = path.join(dir, "s", "local");
		const ro = path.join(unit, "pkg");
		fs.mkdirSync(path.join(ro, "inner"), { recursive: true });
		fs.writeFileSync(path.join(ro, "inner", "a.go"), "package a");
		fs.writeFileSync(path.join(ro, "b.go"), "package b");
		const copy = path.join(scratch.root, "copy");
		const readOnly = [path.join(ro, "inner"), ro, path.join(copy, "pkg", "inner"), path.join(copy, "pkg")];
		try {
			// Control first: the same tree with writable directories copies whole.
			const control = path.join(scratch.root, "control");
			expect(ns.copyLocalRootUnit(unit, control)).toBeUndefined();
			expect(fs.readFileSync(path.join(control, "pkg", "inner", "a.go"), "utf8")).toBe("package a");
			fs.chmodSync(path.join(ro, "inner"), 0o555);
			fs.chmodSync(ro, 0o555);
			expect(ns.checkLocalRootUnit(unit)).toBeUndefined();
			expect(ns.copyLocalRootUnit(unit, copy)).toBeUndefined();
			expect(fs.readFileSync(path.join(copy, "pkg", "inner", "a.go"), "utf8")).toBe("package a");
			expect(fs.readFileSync(path.join(copy, "pkg", "b.go"), "utf8")).toBe("package b");
			// The copy keeps the mode the host keeps. Windows has one read-only attribute in place of POSIX modes, and the
			// attribute does not stop a directory taking new entries: there the row shows the copy carries the attribute.
			expect(fs.statSync(path.join(copy, "pkg")).mode & 0o777).toBe(hostMode(0o555));
			expect(fs.statSync(path.join(copy, "pkg", "inner")).mode & 0o777).toBe(hostMode(0o555));
		} finally {
			for (const entry of readOnly) if (fs.existsSync(entry)) fs.chmodSync(entry, 0o755);
		}
	});

	it("a refused unit copy leaves no partial destination", () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		const unit = path.join(dir, "s", "local");
		fs.mkdirSync(path.join(unit, "sub"), { recursive: true });
		for (let n = 0; n < 20; n++) fs.writeFileSync(path.join(unit, `note-${n}.md`), `note ${n}`);
		const copy = path.join(scratch.root, "copy");
		// The copy refuses `unsupported` at an entry it cannot carry, after it has made the destination. On a POSIX host
		// that entry is a FIFO: neither a file nor a link. A Windows directory holds no FIFO at all (a named pipe there
		// lives in its own namespace, \\.\pipe\, and the mkfifo the POSIX tools ship leaves an ordinary file, which the
		// copy carries), so the entry the copy cannot carry there is a link the host refuses to make: Windows refuses
		// every link an account without the symbolic-link right asks for, and Node reports that as EPERM. This host's
		// account holds that right, so the row injects the refusal it would meet.
		const refusing = path.join(unit, "sub", process.platform === "win32" ? "link" : "pipe");
		if (process.platform === "win32") {
			fs.symlinkSync(path.join(unit, "note-0.md"), refusing);
			let partial: string[] = [];
			const symlink = spyOn(fs, "symlinkSync").mockImplementation((() => {
				partial = fs.readdirSync(copy);
				throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
			}) as typeof fs.symlinkSync);
			try {
				expect(ns.copyLocalRootUnit(unit, copy)).toMatchObject({
					kind: "unsupported",
					reason: "a link cannot be kept as a link here (EPERM)",
				});
			} finally {
				symlink.mockRestore();
			}
			// The instrument: the destination held what the copy had made when the link was refused.
			expect(partial).toContain("sub");
		} else {
			const made = Bun.spawnSync(["mkfifo", refusing]);
			if (made.exitCode !== 0) throw new Error(`setup: mkfifo failed: ${made.stderr.toString()}`);
			expect(ns.copyLocalRootUnit(unit, copy)).toMatchObject({ kind: "unsupported" });
		}
		expect(fs.existsSync(copy)).toBe(false);
		// Control: a destination that already exists is refused and left as it was.
		fs.rmSync(refusing);
		fs.mkdirSync(copy);
		fs.writeFileSync(path.join(copy, "theirs.md"), "theirs");
		expect(ns.isRefusal(ns.copyLocalRootUnit(unit, copy) as ns.NsRefusal)).toBe(true);
		expect(fs.readdirSync(copy)).toEqual(["theirs.md"]);
	});

	it("a namespace boundary added to the source during the copy is not carried into the destination", async () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		const unit = path.join(dir, "s", "local");
		const subs = Array.from({ length: 50 }, (_, n) => `sub-${n}`);
		for (const sub of subs) {
			fs.mkdirSync(path.join(unit, sub), { recursive: true });
			for (let n = 0; n < 60; n++) fs.writeFileSync(path.join(unit, sub, `f-${n}.md`), `${sub} ${n}`);
		}
		const copy = path.join(scratch.root, "copy");
		const child = spawnNsChild(`
const unit = ${JSON.stringify(unit)};
const copy = ${JSON.stringify(copy)};
const subs = ${JSON.stringify(subs)};
say("ready");
holdUntilFile(copy);
let created = 0;
for (const sub of subs) {
	if (fs.existsSync(path.join(copy, sub))) continue;
	fs.mkdirSync(path.join(unit, sub, ".omp-ns"));
	created++;
}
say(created);`);
		expect(await child.next()).toBe("ready");
		const result = ns.copyLocalRootUnit(unit, copy);
		const created = (await child.next()) as number;
		expect(await child.finish()).toBe(0);
		if (created === 0) throw new Error("UNKNOWN: the child made no boundary while the copy ran");
		const carried = fs.existsSync(copy)
			? namesWithoutFollowing(copy).filter(name => path.basename(name) === ns.NS_DIR)
			: [];
		expect(carried).toEqual([]);
		expect(result).toMatchObject({ kind: "needs-recovery", reason: "the local root holds a namespace boundary" });
	});

	it("a link whose target is not UTF-8 keeps its target bytes", () => {
		const dir = scratch.dir;
		publishJournal(path.join(dir, "s.jsonl"), randomUUID());
		const unit = path.join(dir, "s", "local");
		fs.mkdirSync(unit, { recursive: true });
		const odd = path.join(unit, "odd");
		const target = Buffer.from([0x2e, 0x2e, 0x2f, 0x66, 0xff, 0x6f]); // "../f\xffo"
		if (process.platform === "win32") {
			// A POSIX link target is bytes, which need not be UTF-8. Windows keeps a link target as UTF-16 text and
			// takes one from Node as UTF-8, so the byte 0xff names nothing there and the host refuses the link: on
			// Windows CI, "ENOENT: no such file or directory, symlink '../f\ufffdo'". What the host does hold, the copy
			// keeps byte for byte, which is the rule this row states on every host.
			expect(() => fs.symlinkSync(target as unknown as string, odd)).toThrow();
			expect(fs.lstatSync(odd, { throwIfNoEntry: false })).toBeUndefined();
			fs.writeFileSync(path.join(unit, "f"), "f");
			fs.symlinkSync(path.join(unit, "f"), odd);
		} else {
			fs.symlinkSync(target as unknown as string, odd);
			expect(Buffer.compare(fs.readlinkSync(odd, { encoding: "buffer" }), target)).toBe(0);
		}
		const kept = fs.readlinkSync(odd, { encoding: "buffer" });
		expect(ns.checkLocalRootUnit(unit)).toBeUndefined();
		const copy = path.join(scratch.root, "copy");
		expect(ns.copyLocalRootUnit(unit, copy)).toBeUndefined();
		expect(Buffer.compare(fs.readlinkSync(path.join(copy, "odd"), { encoding: "buffer" }), kept)).toBe(0);
	});
});

describe("journal-ns local root: a move's publication", () => {
	let scratch: TmpDomain;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	function ok<T extends object>(value: T | ns.NsRefusal | ns.Unknown): T {
		if (ns.isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
			throw new Error(`refused: ${JSON.stringify(value)}`);
		}
		return value as T;
	}

	async function moveTo(destination: string, hooks?: ns.MoveHooks): Promise<ns.MoveSettlement> {
		const sessionId = randomUUID();
		const file = path.join(scratch.dir, "a.jsonl");
		publishJournal(file, sessionId, `${sessionHeader(sessionId)}${JSON.stringify({ type: "message", n: 1 })}\n`);
		const held = reserved(sessionId);
		cleanups.push(() => held.release());
		const writer = ok(await ns.bindWriter({ path: file, sessionId, reservation: held, mode: "owner" }));
		cleanups.push(() => ns.releaseWriter(writer));
		const settled = await ns.moveOwnedNoReplace({
			writer,
			destination,
			reservation: held,
			drainAtSource: async () => {},
			hooks,
		});
		if (settled.binding !== "unresolved" && settled.binding !== writer) {
			const moved = settled.binding;
			cleanups.push(() => ns.releaseWriter(moved));
		}
		return settled;
	}

	/** A ready domain at E/t/local, made while t had no owner. */
	function unitDomain(): { holder: string; unit: string } {
		const holder = scratch.domain("dest").dir;
		fs.mkdirSync(path.join(holder, "t"));
		const unit = path.join(holder, "t", "local");
		ok(ns.createInitializedDirectory(unit, "sessions"));
		return { holder, unit };
	}

	it("a move whose destination lies in a local root once its owner appears after staging publishes nothing", async () => {
		const { holder, unit } = unitDomain();
		const destination = path.join(unit, "b.jsonl");
		const settled = await moveTo(destination, {
			afterStage: () => fs.writeFileSync(path.join(holder, "t.jsonl"), sessionHeader(randomUUID())),
		});
		expect(ns.classifyEntry(path.join(holder, "t"), "local")).toEqual({ kind: "local-root" });
		expect(fs.existsSync(destination)).toBe(false);
		expect(settled).toMatchObject({ disposition: "refused" });
	});

	it("the same move with no owner appearing moves", async () => {
		const { unit } = unitDomain();
		const destination = path.join(unit, "b.jsonl");
		expect(await moveTo(destination)).toMatchObject({ disposition: "moved" });
		expect(fs.existsSync(destination)).toBe(true);
	});
});
