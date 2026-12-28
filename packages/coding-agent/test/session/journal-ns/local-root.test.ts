import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
});
