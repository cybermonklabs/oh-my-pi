import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	appendOwned,
	type BindingReceipt,
	bindWriter,
	isRefusal,
	type NsRefusal,
	type PublishReceipt,
	publishSpend,
	releaseStage,
	releaseWriter,
	replaceOwned,
	retireOwned,
	retireSpend,
	type SpendOutcome,
	selectForDelete,
	tryWithGates,
	type Unknown,
	updateTitleOwned,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { sealedMode } from "../../../src/session/journal-ns/domain";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import {
	encodeSpendSidecar,
	type SpendFileIdentity,
	spendFromSidecar,
	spendSidecarPath,
} from "../../../src/session/session-spend";
import { serializeTitleSlot } from "../../../src/session/session-title-slot";
import {
	mutableFamily,
	publishJournal,
	reserved,
	sealedStage,
	sessionHeader,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function titleSlot(title: string): string {
	return serializeTitleSlot({ title, source: "user", updatedAt: new Date(0).toISOString() });
}

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

/** The journal state a sidecar binds, as `lstat` reads it now. */
function stateOf(file: string): SpendFileIdentity {
	const stat = fs.lstatSync(file, { bigint: true });
	return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
}

/** The cost the sidecar of `file` publishes for its current state; undefined when spend reads unknown. */
function spendOf(file: string): number | undefined {
	return spendFromSidecar(fs.readFileSync(spendSidecarPath(file), "latin1"), stateOf(file));
}

function kept(reason: string): SpendOutcome {
	return { kind: "kept-unknown", reason } as SpendOutcome;
}

describe("journal-ns spend", () => {
	let scratch: TmpDomain;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		__setJournalNsNativeForTests(undefined);
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	function live(name: string, text?: (id: string) => string) {
		const file = path.join(scratch.dir, name);
		const sessionId = randomUUID();
		const initial = text ? text(sessionId) : sessionHeader(sessionId) + message(1);
		const receipt = publishJournal(file, sessionId, initial);
		return { file, sessionId, initial, receipt, sidecar: spendSidecarPath(file) };
	}

	async function bound(file: string, sessionId: string, mode: "owner" | "maintenance" = "owner") {
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode }));
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	function spend(
		file: string,
		journal: BindingReceipt | PublishReceipt,
		cost: number,
		authority: "fresh" | "owner",
	): SpendOutcome {
		return ok(tryWithGates([mutableFamily(file)], gates => publishSpend(gates, journal, cost, authority)));
	}

	function unspend(file: string, journal: BindingReceipt, authority: Parameters<typeof retireSpend>[2]): SpendOutcome {
		return ok(tryWithGates([mutableFamily(file)], gates => retireSpend(gates, journal, authority)));
	}

	/** The fresh files spend left in the directory's metadata scratch. */
	function leftovers(): string[] {
		return fs.readdirSync(path.join(scratch.dir, ".omp-ns", "tmp")).filter(name => name.startsWith("spend-"));
	}

	it("publishes a fresh sidecar without replacement after the journal's rename", () => {
		const { file, receipt, sidecar } = live("a.jsonl");
		expect(spend(file, receipt, 1.25, "fresh")).toEqual({ kind: "published" });
		expect(fs.readFileSync(sidecar, "latin1")).toBe(encodeSpendSidecar(1.25, stateOf(file))!);
		expect(spendOf(file)).toBe(1.25);
		expect(fs.lstatSync(sidecar).nlink).toBe(1);
		// A summary is replaced by a plain rename, which a host with a read-only attribute refuses over a sealed
		// name. The summary is never sealed: it is published writable and nothing seals it afterwards.
		expect(sealedMode(fs.lstatSync(sidecar).mode & 0o777)).toBe(false);
		expect(spend(file, receipt, 1.25, "fresh")).toEqual({ kind: "already-valid" });
		expect(leftovers()).toEqual([]);

		// A peer publishes the sidecar between the module's check and its rename: the rename never replaces it.
		const b = live("b.jsonl");
		const peer = "peer's summary\n";
		__setJournalNsNativeForTests({
			renameNoReplace: (from, to) => {
				if (to === b.sidecar) fs.writeFileSync(to, peer);
				defaultJournalNsNative.renameNoReplace(from, to);
			},
		});
		expect(spend(b.file, b.receipt, 2, "fresh")).toEqual(kept("occupied-invalid"));
		expect(fs.readFileSync(b.sidecar, "utf8")).toBe(peer);
		expect(leftovers()).toEqual([]);
	});

	it("an occupied invalid sidecar is kept and spend reads unknown", async () => {
		const { file, sessionId, receipt, sidecar } = live("a.jsonl");
		const garbage = "not a summary\n";
		fs.writeFileSync(sidecar, garbage);
		expect(spend(file, receipt, 3, "fresh")).toEqual(kept("occupied-invalid"));
		const writer = await bound(file, sessionId);
		expect(spend(file, writer.receipt, 3, "owner")).toEqual(kept("unproven"));
		expect(fs.readFileSync(sidecar, "utf8")).toBe(garbage);
		expect(spendOf(file)).toBeUndefined();

		// A valid summary of another journal at the name is no stale-file permit either.
		const other = live("other.jsonl");
		expect(spend(other.file, other.receipt, 4, "fresh")).toEqual({ kind: "published" });
		const foreign = fs.readFileSync(other.sidecar, "latin1");
		fs.rmSync(sidecar);
		fs.writeFileSync(sidecar, foreign, "latin1");
		expect(spend(file, receipt, 3, "fresh")).toEqual(kept("occupied-invalid"));
		expect(fs.readFileSync(sidecar, "latin1")).toBe(foreign);
		expect(spendOf(file)).toBeUndefined();
	});

	it("never writes through a symlinked or hard-linked sidecar", async () => {
		const root = live("root.jsonl");
		const { file, sessionId, receipt, sidecar } = live("a.jsonl");
		const writer = await bound(file, sessionId);

		fs.symlinkSync(root.file, sidecar);
		expect(spend(file, receipt, 5, "fresh")).toEqual(kept("symlink"));
		expect(spend(file, writer.receipt, 5, "owner")).toEqual(kept("symlink"));
		expect(unspend(file, writer.receipt, "owner")).toEqual(kept("symlink"));
		expect(fs.lstatSync(sidecar).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(root.file, "utf8")).toBe(root.initial);
		fs.rmSync(sidecar);

		// The archive case: the sidecar is a hard link of the live root journal. The root's first bytes stay its own.
		fs.linkSync(root.file, sidecar);
		expect(spend(file, receipt, 5, "fresh")).toEqual(kept("multiply-linked"));
		expect(spend(file, writer.receipt, 5, "owner")).toEqual(kept("multiply-linked"));
		expect(unspend(file, writer.receipt, "owner")).toEqual(kept("multiply-linked"));
		expect(fs.readFileSync(root.file, "utf8")).toBe(root.initial);
		expect(fs.statSync(sidecar).ino).toBe(fs.statSync(root.file).ino);
		fs.rmSync(sidecar);

		// A summary this journal's owner published, later linked to a second name, is no longer replaced or removed.
		expect(spend(file, writer.receipt, 5, "owner")).toEqual({ kind: "published" });
		const summary = fs.readFileSync(sidecar, "latin1");
		const second = path.join(scratch.dir, "keep.txt");
		fs.linkSync(sidecar, second);
		ok(appendOwned(writer, Buffer.from(message(2))));
		expect(spend(file, writer.receipt, 6, "owner")).toEqual(kept("multiply-linked"));
		expect(unspend(file, writer.receipt, "owner")).toEqual(kept("multiply-linked"));
		expect(fs.readFileSync(sidecar, "latin1")).toBe(summary);
		expect(fs.readFileSync(second, "latin1")).toBe(summary);
	});

	it("replaces a summary only when it validated against this journal", async () => {
		const { file, sessionId, sidecar } = live("a.jsonl", id => titleSlot("old") + sessionHeader(id) + message(1));
		const writer = await bound(file, sessionId);
		expect(spend(file, writer.receipt, 1, "owner")).toEqual({ kind: "published" });
		expect(spendOf(file)).toBe(1);

		// An append: the old summary named this journal's file, so the owner replaces it; fresh authority never does.
		ok(appendOwned(writer, Buffer.from(message(2))));
		expect(spendOf(file)).toBeUndefined();
		expect(spend(file, writer.receipt, 2, "fresh")).toEqual(kept("occupied-invalid"));
		expect(spend(file, writer.receipt, 2, "owner")).toEqual({ kind: "published" });
		expect(spendOf(file)).toBe(2);

		// A receipt the journal moved past (a title edit of the same length) proves nothing.
		const stale = writer.receipt;
		ok(updateTitleOwned(writer, { offset: 0, bytes: Buffer.from(titleSlot("new")) }));
		expect(fs.statSync(file).size).toBe(stale.version.length);
		const before = fs.readFileSync(sidecar, "latin1");
		expect(spend(file, stale, 9, "owner")).toEqual(kept("unproven"));
		expect(fs.readFileSync(sidecar, "latin1")).toBe(before);
		expect(spend(file, writer.receipt, 2.5, "owner")).toEqual({ kind: "published" });

		// A replacement moves the journal to a new file: the sidecar this owner published still proves itself.
		const family = mutableFamily(file);
		const successor = sealedStage(family, titleSlot("new") + sessionHeader(sessionId) + message(1) + message(3));
		cleanups.push(() => releaseStage(successor));
		ok(tryWithGates([family], gates => replaceOwned(gates, writer, successor, writer.receipt.version)));
		expect(spendOf(file)).toBeUndefined();
		expect(spend(file, writer.receipt, 3, "owner")).toEqual({ kind: "published" });
		expect(spendOf(file)).toBe(3);

		// A summary of another journal at the name is not this journal's: the owner keeps it.
		const other = live("other.jsonl");
		expect(spend(other.file, other.receipt, 7, "fresh")).toEqual({ kind: "published" });
		const foreign = fs.readFileSync(other.sidecar, "latin1");
		fs.rmSync(sidecar);
		fs.writeFileSync(sidecar, foreign, "latin1");
		expect(spend(file, writer.receipt, 4, "owner")).toEqual(kept("unproven"));
		expect(fs.readFileSync(sidecar, "latin1")).toBe(foreign);
	});

	it("a publication receipt the journal moved past (a title edit of the same length) binds no summary", async () => {
		const { file, sessionId, receipt, sidecar } = live(
			"a.jsonl",
			id => titleSlot("old") + sessionHeader(id) + message(1),
		);
		const writer = await bound(file, sessionId);
		ok(updateTitleOwned(writer, { offset: 0, bytes: Buffer.from(titleSlot("new")) }));
		releaseWriter(writer);
		// The same length at the same file: only the record's version tells the receipt is stale.
		expect(fs.statSync(file).size).toBe(receipt.proof.length);
		expect(fs.readFileSync(file, "utf8").startsWith(titleSlot("new"))).toBe(true);
		expect({ outcome: spend(file, receipt, 9, "fresh"), sidecar: fs.existsSync(sidecar) }).toEqual({
			outcome: kept("unproven"),
			sidecar: false,
		});
	});

	it("retireSpend removes only a proven summary", async () => {
		const retire = async (file: string, sessionId: string) => {
			const selection = ok(await selectForDelete(file, sessionId));
			const writer: WriterBinding = await bound(file, sessionId, "maintenance");
			const receipt = writer.receipt;
			const record = ok(
				tryWithGates([mutableFamily(file)], gates => retireOwned(gates, writer, { kind: "delete", selection })),
			);
			return { receipt, record };
		};

		// A retired journal's own summary goes with it.
		const a = live("a.jsonl");
		expect(spend(a.file, a.receipt, 1, "fresh")).toEqual({ kind: "published" });
		const retiredA = await retire(a.file, a.sessionId);
		expect(fs.existsSync(a.file)).toBe(false);
		expect(unspend(a.file, retiredA.receipt, { ...retiredA.record, operationId: randomUUID() })).toEqual(
			kept("unproven"),
		);
		expect(fs.existsSync(a.sidecar)).toBe(true);
		expect(unspend(a.file, retiredA.receipt, retiredA.record)).toEqual({ kind: "removed" });
		expect(fs.existsSync(a.sidecar)).toBe(false);
		expect(unspend(a.file, retiredA.receipt, retiredA.record)).toEqual({ kind: "absent" });

		// A sidecar that summarizes another journal stays after the retirement.
		const b = live("b.jsonl");
		const other = live("other.jsonl");
		expect(spend(other.file, other.receipt, 2, "fresh")).toEqual({ kind: "published" });
		const foreign = fs.readFileSync(other.sidecar, "latin1");
		fs.writeFileSync(b.sidecar, foreign, "latin1");
		const retiredB = await retire(b.file, b.sessionId);
		expect(unspend(b.file, retiredB.receipt, retiredB.record)).toEqual(kept("unproven"));
		expect(fs.readFileSync(b.sidecar, "latin1")).toBe(foreign);

		// The owner removes its own current summary; a summary of another journal stays.
		const c = live("c.jsonl");
		const writer = await bound(c.file, c.sessionId);
		expect(spend(c.file, writer.receipt, 3, "owner")).toEqual({ kind: "published" });
		expect(unspend(c.file, writer.receipt, "owner")).toEqual({ kind: "removed" });
		expect(fs.existsSync(c.sidecar)).toBe(false);
		expect(unspend(c.file, writer.receipt, "owner")).toEqual({ kind: "absent" });
		fs.writeFileSync(c.sidecar, foreign, "latin1");
		expect(unspend(c.file, writer.receipt, "owner")).toEqual(kept("unproven"));
		expect(fs.readFileSync(c.sidecar, "latin1")).toBe(foreign);
	});

	it("cost zero is a valid summary", async () => {
		const { file, sessionId } = live("a.jsonl");
		// Bound first: the binding may touch the journal's metadata, which the summary binds.
		const writer = await bound(file, sessionId);
		expect(spend(file, writer.receipt, 0, "fresh")).toEqual({ kind: "published" });
		expect(spendOf(file)).toBe(0);
		expect(spend(file, writer.receipt, 0, "fresh")).toEqual({ kind: "already-valid" });
		expect(spend(file, writer.receipt, 0, "owner")).toEqual({ kind: "already-valid" });
		// Zero is a summary, not missing data: a fresh publication of another cost does not take its place.
		expect(spend(file, writer.receipt, 1, "fresh")).toEqual(kept("occupied-invalid"));
		expect(spendOf(file)).toBe(0);
	});
});
