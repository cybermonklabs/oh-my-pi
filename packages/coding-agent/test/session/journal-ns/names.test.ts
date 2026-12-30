import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ClassifiedEntry,
	classifyEntry,
	classifyName,
	isProtected,
	isRefusal,
	NS_DIR,
} from "../../../src/session/journal-ns";
import { slotKeyFor } from "../../../src/session/journal-ns/names";

/** A registry as the module writes it, by hand: these rows read only its name policy and custom journals. */
function writeRegistry(dir: string, fields: { namePolicy: "exact" | "ascii-fold"; customJournals: string[] }): void {
	fs.mkdirSync(path.join(dir, NS_DIR), { mode: 0o700 });
	const stat = fs.statSync(dir, { bigint: true });
	const registry = {
		format: "omp-ns/1",
		registryId: "0123456789abcdef0123456789abcdef",
		dir: { volume: String(stat.dev), fileId: String(stat.ino) },
		role: "sessions",
		namePolicy: fields.namePolicy,
		state: "ready",
		allocationLog: { volume: "0", fileId: "0" },
		customJournals: fields.customJournals,
	};
	fs.writeFileSync(path.join(dir, NS_DIR, "registry"), `${JSON.stringify(registry)}\n`);
}

describe("journal-ns names", () => {
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-names-"));
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("classifies every family member to its stem", () => {
		const cases: [string, ClassifiedEntry][] = [
			["a.jsonl", { kind: "journal", stem: "a" }],
			["a.jsonl.gz", { kind: "archive", stem: "a" }],
			["a.jsonl.spend", { kind: "spend", stem: "a" }],
			["a.jsonl.gz.spend", { kind: "archive-spend", stem: "a" }],
			["a.jsonl.1234567890123456789.bak", { kind: "rewrite-backup", stem: "a" }],
			["a.jsonl.uncopied", { kind: "uncopied-mark", stem: "a" }],
			["uncopied-0a1b2c3d.jsonl", { kind: "derived-mark", stem: "uncopied-0a1b2c3d" }],
			["uncopied-0a1b2c3d-7.jsonl", { kind: "derived-mark", stem: "uncopied-0a1b2c3d-7" }],
			[".a.jsonl.123.tmp", { kind: "legacy-stage", stem: "a" }],
			[".a.jsonl.spend.123.tmp", { kind: "legacy-stage", stem: "a" }],
			[".a.jsonl.lock", { kind: "compat-lock", stem: "a" }],
			[".a.jsonl.lock.os", { kind: "compat-lock", stem: "a" }],
			["a.jsonl.move", { kind: "legacy-stage", stem: "a" }],
			["a.jsonl.4242.0f8e-uuid.move", { kind: "legacy-stage", stem: "a" }],
			[".omp-ns", { kind: "ns-metadata" }],
			["notes.txt", { kind: "ordinary" }],
			// A dot-led journal is a journal of its own, not a legacy form.
			[".a.jsonl", { kind: "journal", stem: ".a" }],
			["2026-12-28T05-37-56-429Z_0193f6.jsonl", { kind: "journal", stem: "2026-12-28T05-37-56-429Z_0193f6" }],
		];
		for (const [name, expected] of cases)
			expect({ name, entry: classifyName(name) }).toEqual({ name, entry: expected });
		for (const [name, expected] of cases)
			expect(isProtected(classifyName(name).kind)).toBe(expected.kind !== "ordinary");
	});

	it("a directory beside a journal or archive is its artifact directory", () => {
		fs.writeFileSync(path.join(root, "a.jsonl"), "{}\n");
		fs.mkdirSync(path.join(root, "a"));
		fs.writeFileSync(path.join(root, "b.jsonl.gz"), "");
		fs.mkdirSync(path.join(root, "b"));
		fs.mkdirSync(path.join(root, "lonely"));
		fs.writeFileSync(path.join(root, "c.jsonl"), "{}\n");
		fs.writeFileSync(path.join(root, "c"), "a file, not a directory");

		expect(classifyEntry(root, "a")).toEqual({ kind: "artifact-dir", stem: "a" });
		expect(classifyEntry(root, "b")).toEqual({ kind: "artifact-dir", stem: "b" });
		// Controls: a directory with no journal beside it, and a file that shares a journal's stem.
		expect(classifyEntry(root, "lonely")).toEqual({ kind: "ordinary" });
		expect(classifyEntry(root, "c")).toEqual({ kind: "ordinary" });
		// An absent entry is classified by its name.
		expect(classifyEntry(root, "absent.jsonl")).toEqual({ kind: "journal", stem: "absent" });
	});

	it("a registered custom journal name is a journal", () => {
		fs.writeFileSync(path.join(root, "custom.log"), "{}\n");
		expect(classifyEntry(root, "custom.log")).toEqual({ kind: "ordinary" });

		writeRegistry(root, { namePolicy: "exact", customJournals: ["custom.log"] });
		expect(classifyEntry(root, "custom.log")).toEqual({ kind: "journal", stem: "custom" });
		fs.mkdirSync(path.join(root, "custom"));
		expect(classifyEntry(root, "custom")).toEqual({ kind: "artifact-dir", stem: "custom" });
		expect(classifyEntry(root, "other.log")).toEqual({ kind: "ordinary" });

		// A registry that cannot be read is a refusal, never "no custom journals".
		fs.writeFileSync(path.join(root, NS_DIR, "registry"), "{not json");
		const refused = classifyEntry(root, "custom.log");
		expect(isRefusal(refused)).toBe(true);
		expect(refused).toMatchObject({ kind: "lock-domain-unavailable", dir: root });
	});

	it("refuses names the policy cannot fold to one slot", () => {
		for (const name of ["É.jsonl", "a.jsonl.", "a .jsonl", "a.jsonl:x", "ABCDEF~1.JSO"]) {
			const refused = slotKeyFor(name, "ascii-fold");
			expect({ name, refused }).toMatchObject({ name, refused: { kind: "unsupported", path: name } });
		}
		expect(slotKeyFor("A.jsonl", "ascii-fold")).toBe(slotKeyFor("a.jsonl", "ascii-fold") as string);
		expect(slotKeyFor("a.jsonl", "ascii-fold")).toBe("a.jsonl");
		expect(slotKeyFor("A.jsonl", "exact")).not.toBe(slotKeyFor("a.jsonl", "exact") as string);
		expect(slotKeyFor("A.jsonl", "exact")).toBe("A.jsonl");

		// Under ascii-fold a case alias of a family member is that member: `A.JSONL` is the journal `A`.
		writeRegistry(root, { namePolicy: "ascii-fold", customJournals: [] });
		expect(classifyEntry(root, "A.JSONL")).toEqual({ kind: "journal", stem: "A" });
		expect(classifyEntry(root, ".OMP-NS")).toEqual({ kind: "ns-metadata" });
	});

	it("a kill tombstone beside a journal or an archive is a lifecycle-mark", () => {
		expect(classifyName("a.jsonl.tombstone")).toEqual({ kind: "lifecycle-mark", stem: "a" });
		expect(classifyName("a.jsonl.gz.tombstone")).toEqual({ kind: "lifecycle-mark", stem: "a" });
		expect(isProtected("lifecycle-mark")).toBe(true);
		// An absent tombstone is classified by its name, so ordinary output can refuse it before it exists.
		expect(classifyEntry(root, "child.jsonl.tombstone")).toEqual({ kind: "lifecycle-mark", stem: "child" });
		// Only the two family forms are marks.
		expect(classifyName("a.tombstone")).toEqual({ kind: "ordinary" });
	});
});
