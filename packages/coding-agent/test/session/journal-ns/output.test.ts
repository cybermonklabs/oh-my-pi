import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	admitOrdinaryOutput,
	commitOrdinaryOutput,
	isRefusal,
	type NsRefusal,
	type OutputAdmission,
} from "../../../src/session/journal-ns";
import { type EntryKind, NS_DIR } from "../../../src/session/journal-ns/names";
import {
	publishJournal,
	replacePublished,
	runNsChildSync,
	sessionHeader,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function admitted(target: string): OutputAdmission {
	const admission = admitOrdinaryOutput(target);
	if (isRefusal(admission)) throw new Error(`${target} refused: ${JSON.stringify(admission)}`);
	return admission;
}

function refusalOf(target: string): NsRefusal {
	const admission = admitOrdinaryOutput(target);
	if (!isRefusal(admission)) throw new Error(`${target} was admitted`);
	return admission;
}

/** An ordinary replacement as generic output makes it: a fresh file beside the target, renamed over it. */
function replaceFile(target: string, text: string): "replaced" {
	const part = `${target}.${randomUUID()}.part`;
	fs.writeFileSync(part, text);
	replacePublished(part, target);
	return "replaced";
}

/** Whether a second process can take the native gate of `dir` now. */
function gateFree(dir: string): boolean {
	const [free] = runNsChildSync(`
const handle = nsNative.journalNsNative().openDirectory(${JSON.stringify(dir)});
const acquired = handle.tryLockGate();
handle.close();
say(acquired);`);
	return free as boolean;
}

/** A registry as the module writes it, by hand: classification reads only its name policy and custom journals. */
function writeRegistry(dir: string, customJournals: string[]): void {
	fs.mkdirSync(path.join(dir, NS_DIR), { mode: 0o700 });
	const stat = fs.statSync(dir, { bigint: true });
	const registry = {
		format: "omp-ns/1",
		registryId: randomUUID(),
		dir: { volume: String(stat.dev), fileId: String(stat.ino) },
		role: "sessions",
		state: "ready",
		namePolicy: "exact",
		allocationLog: { volume: "0", fileId: "0" },
		customJournals,
	};
	fs.writeFileSync(path.join(dir, NS_DIR, "registry"), `${JSON.stringify(registry)}\n`);
}

describe("journal-ns ordinary output", () => {
	let scratch: TmpDomain;
	let dir: string;
	let plain: string;
	let journal: string;
	let initial: string;

	beforeEach(() => {
		scratch = tmpDomain();
		dir = scratch.dir;
		plain = path.join(scratch.root, "plain");
		fs.mkdirSync(plain);
		journal = path.join(dir, "s.jsonl");
		const sessionId = randomUUID();
		initial = sessionHeader(sessionId);
		publishJournal(journal, sessionId, initial);
	});

	afterEach(() => {
		scratch.remove();
	});

	it("an ordinary name gets ordinary replacement after gated revalidation", () => {
		const notes = path.join(dir, "notes.md");
		fs.writeFileSync(notes, "old");
		const admission = admitted(notes);
		expect(admission.path).toBe(notes);
		expect(gateFree(dir)).toBe(true);
		let gated: boolean | undefined;
		const result = commitOrdinaryOutput(admission, () => {
			gated = !gateFree(dir);
			return replaceFile(notes, "new");
		});
		expect(result).toBe("replaced");
		expect(gated).toBe(true);
		expect(fs.readFileSync(notes, "utf8")).toBe("new");

		// Output into a directory that is no session domain is ordinary output too, under that directory's gate.
		const report = path.join(plain, "report.txt");
		let gatedPlain: boolean | undefined;
		expect(
			commitOrdinaryOutput(admitted(report), () => {
				gatedPlain = !gateFree(plain);
				return replaceFile(report, "report");
			}),
		).toBe("replaced");
		expect(gatedPlain).toBe(true);
		expect(fs.readFileSync(report, "utf8")).toBe("report");

		// The target became an alias of the journal after admission: the gated commit classifies again and refuses.
		const out = path.join(dir, "out.txt");
		const late = admitted(out);
		fs.symlinkSync(journal, out);
		let ran = false;
		expect(
			commitOrdinaryOutput(late, () => {
				ran = true;
				return replaceFile(out, "clobber");
			}),
		).toMatchObject({ kind: "protected", path: out, entry: "journal" });
		expect(ran).toBe(false);
		expect(fs.readFileSync(journal, "utf8")).toBe(initial);
		expect(fs.lstatSync(out).isSymbolicLink()).toBe(true);
	});

	it("a protected family name, a stage, a debt record or a registered custom journal is refused", () => {
		const family: [string, EntryKind][] = [
			["s.jsonl", "journal"],
			["s.jsonl.spend", "spend"],
			["s.jsonl.gz", "archive"],
			["s.jsonl.gz.spend", "archive-spend"],
			["s.jsonl.3.bak", "rewrite-backup"],
			["s.jsonl.uncopied", "uncopied-mark"],
			["uncopied-0123abcd.jsonl", "derived-mark"],
			[".s.jsonl.lock", "compat-lock"],
			["S.JSONL", "journal"],
		];
		for (const [name, entry] of family) {
			expect(refusalOf(path.join(dir, name))).toEqual({ kind: "protected", path: path.join(dir, name), entry });
		}
		fs.mkdirSync(path.join(dir, "s"));
		expect(refusalOf(path.join(dir, "s"))).toMatchObject({ kind: "protected", entry: "artifact-dir" });

		// Stages: a legacy staging name beside the journal, and the module's private stage namespace.
		expect(refusalOf(path.join(dir, ".s.jsonl.1234.tmp"))).toMatchObject({
			kind: "protected",
			entry: "legacy-stage",
		});
		expect(refusalOf(path.join(dir, "s.jsonl.move"))).toMatchObject({ kind: "protected", entry: "legacy-stage" });
		expect(refusalOf(path.join(dir, NS_DIR, "stage", "x"))).toMatchObject({
			kind: "protected",
			entry: "ns-metadata",
		});
		expect(refusalOf(path.join(dir, NS_DIR))).toMatchObject({ kind: "protected", entry: "ns-metadata" });

		// Debt records: the tree ledger and its intents live in the metadata directory.
		for (const sub of ["trees", "tree-intents", "decisions"]) {
			expect(refusalOf(path.join(dir, NS_DIR, sub, "record"))).toMatchObject({
				kind: "protected",
				entry: "ns-metadata",
			});
		}

		// A registered custom journal is a journal by registration, whatever its spelling.
		const custom = path.join(scratch.root, "custom");
		fs.mkdirSync(custom);
		writeRegistry(custom, ["custom.log"]);
		expect(refusalOf(path.join(custom, "custom.log"))).toMatchObject({ kind: "protected", entry: "journal" });
		admitted(path.join(custom, "other.log"));

		// Control: ordinary names in the same directories.
		admitted(path.join(dir, "notes.md"));
		admitted(path.join(dir, "s.json"));
		admitted(path.join(plain, "s.txt"));
	});

	it("an alias leaf cannot switch the classifier", () => {
		const notes = path.join(dir, "notes.md");
		fs.writeFileSync(notes, "notes");
		const link = path.join(dir, "link.txt");
		fs.symlinkSync(journal, link);
		expect(refusalOf(link)).toEqual({ kind: "protected", path: link, entry: "journal" });
		const chained = path.join(plain, "chained.txt");
		fs.symlinkSync(link, chained);
		expect(refusalOf(chained)).toMatchObject({ kind: "protected", entry: "journal" });
		const meta = path.join(dir, "meta.txt");
		fs.symlinkSync(path.join(dir, NS_DIR, "registry"), meta);
		expect(refusalOf(meta)).toMatchObject({ kind: "protected", entry: "ns-metadata" });

		// A directory alias cannot carry output into the metadata directory.
		const into = path.join(plain, "into");
		fs.symlinkSync(path.join(dir, NS_DIR, "tmp"), into);
		expect(refusalOf(path.join(into, "x.txt"))).toMatchObject({ kind: "protected", entry: "ns-metadata" });

		// A dangling alias or a loop cannot be proved.
		const dangling = path.join(dir, "dangling.txt");
		fs.symlinkSync(path.join(dir, "missing.txt"), dangling);
		expect(refusalOf(dangling)).toMatchObject({ kind: "unsupported", reason: "a dangling leaf alias" });
		const loopA = path.join(dir, "loop-a.txt");
		const loopB = path.join(dir, "loop-b.txt");
		fs.symlinkSync(loopB, loopA);
		fs.symlinkSync(loopA, loopB);
		expect(refusalOf(loopA)).toMatchObject({ kind: "unsupported" });

		// A protected name stays protected when it is an alias of an ordinary file.
		const named = path.join(dir, "t.jsonl");
		fs.symlinkSync(notes, named);
		expect(refusalOf(named)).toMatchObject({ kind: "protected", entry: "journal" });

		// Control: an ordinary alias of an ordinary file is ordinary output.
		const fine = path.join(plain, "fine.txt");
		fs.symlinkSync(notes, fine);
		admitted(fine);
		expect(fs.readFileSync(journal, "utf8")).toBe(initial);
	});

	it("a pack-style request naming a journal-family member is refused even if absent", () => {
		for (const where of [dir, plain]) {
			for (const name of ["p.jsonl", "p.jsonl.gz", "p.jsonl.spend", "p.jsonl.2.bak", "p.jsonl.uncopied"]) {
				const target = path.join(where, name);
				expect(fs.existsSync(target)).toBe(false);
				expect(refusalOf(target)).toMatchObject({ kind: "protected", path: target });
			}
			admitted(path.join(where, "p.tar"));
		}
	});

	it("admitOrdinaryOutput refuses a tombstone name, present or absent", () => {
		for (const name of ["k.jsonl.tombstone", "k.jsonl.gz.tombstone"]) {
			const target = path.join(dir, name);
			expect(refusalOf(target)).toEqual({ kind: "protected", path: target, entry: "lifecycle-mark" });
		}
		const present = path.join(dir, "s.jsonl.tombstone");
		fs.writeFileSync(present, "");
		expect(refusalOf(present)).toEqual({ kind: "protected", path: present, entry: "lifecycle-mark" });
		expect(refusalOf(path.join(plain, "k.jsonl.tombstone"))).toMatchObject({ entry: "lifecycle-mark" });
		// Control: a tombstone suffix on a name that is no journal's is ordinary.
		admitted(path.join(dir, "k.tombstone"));
	});

	it("admitOrdinaryOutput refuses a path at or under a local root, and commitOrdinaryOutput rechecks it under the final directory gate", () => {
		// `local` is the local root folder's name (names.ts LOCAL_ROOT_FOLDER; a names row pins it to LOCAL_ROOT_DIR).
		// D/s.jsonl is published: D/s is its artifact directory and D/s/local is its local root, one opaque unit.
		const unit = path.join(dir, "s", "local");
		fs.mkdirSync(path.join(unit, "a"), { recursive: true });
		for (const target of [unit, path.join(unit, "notes.md"), path.join(unit, "a", "b.txt")]) {
			expect(refusalOf(target)).toMatchObject({ kind: "protected", entry: "local-root" });
		}

		// An admission taken before the owner appeared refuses at its commit, and the body never runs.
		const later = path.join(dir, "t", "local");
		fs.mkdirSync(later, { recursive: true });
		const notes = path.join(later, "notes.md");
		const early = admitted(notes);
		publishJournal(path.join(dir, "t.jsonl"), randomUUID());
		let ran = false;
		expect(
			commitOrdinaryOutput(early, () => {
				ran = true;
				return replaceFile(notes, "note");
			}),
		).toMatchObject({ kind: "protected", entry: "local-root" });
		expect(ran).toBe(false);
		expect(fs.existsSync(notes)).toBe(false);

		// Control: the same names in D/local/, with no owner of D, are ordinary output.
		const ownerless = path.join(dir, "local");
		fs.mkdirSync(path.join(ownerless, "a"), { recursive: true });
		const control = path.join(ownerless, "notes.md");
		expect(commitOrdinaryOutput(admitted(control), () => replaceFile(control, "note"))).toBe("replaced");
		admitted(path.join(ownerless, "a", "b.txt"));
	});

	// N.3 and O: a target spelled with `..` after a directory link names what the host's own walk of the spelling
	// reaches, never a fold the module makes of it. A POSIX kernel follows the link before it walks the `..`, so the
	// spelling reaches the parent of the link's target. Windows removes each `..`, with the name before it, from a route
	// before it opens anything (Win32 path normalization), so there the lexical fold is the route the host walks.
	it("admission classifies the kernel's route of a target spelled with .. after a directory link into .omp-ns", () => {
		const registry = path.join(dir, NS_DIR, "registry");
		const hop = path.join(plain, "hop");
		fs.symlinkSync(path.join(dir, NS_DIR, "tmp"), hop, "dir");
		const target = [hop, "..", "registry"].join(path.sep);
		const folded = path.join(plain, "registry");
		expect(path.resolve(target)).toBe(folded);
		if (process.platform === "win32") {
			// Setup: the host resolves the spelling to its lexical fold, an ordinary name in the plain directory.
			fs.writeFileSync(folded, "plain");
			expect(fs.statSync(target, { bigint: true }).ino).toBe(fs.statSync(folded, { bigint: true }).ino);
			admitted(target);
		} else {
			// Setup: the kernel resolves the spelling to the registry; the lexical form names plain/registry.
			expect(fs.statSync(target).ino).toBe(fs.statSync(registry).ino);
			expect(refusalOf(target)).toMatchObject({ kind: "protected", entry: "ns-metadata" });
		}
	});

	it("a caller writing its spelled target with .. after a directory link leaves the registry intact", () => {
		const registry = path.join(dir, NS_DIR, "registry");
		const hop = path.join(plain, "hop");
		fs.symlinkSync(path.join(dir, NS_DIR, "tmp"), hop, "dir");
		const target = [hop, "..", "registry"].join(path.sep);
		const before = fs.readFileSync(registry, "utf8");
		const admission = admitOrdinaryOutput(target);
		if (!isRefusal(admission)) commitOrdinaryOutput(admission, () => replaceFile(target, "clobber\n"));
		expect(fs.readFileSync(registry, "utf8")).toBe(before);
	});

	it("the same .. spelling through a directory link into a local root is refused", () => {
		const unit = path.join(dir, "s", "local");
		fs.mkdirSync(path.join(unit, "a"), { recursive: true });
		fs.writeFileSync(path.join(unit, "notes.md"), "note");
		const hop = path.join(plain, "hop2");
		fs.symlinkSync(path.join(unit, "a"), hop, "dir");
		const target = [hop, "..", "notes.md"].join(path.sep);
		if (process.platform === "win32") {
			// Windows walks the lexical fold (N.3 and O, above the first `..` row): the spelling names plain/notes.md,
			// never the local root's notes, so it is ordinary output and the local root is untouched.
			const folded = path.join(plain, "notes.md");
			fs.writeFileSync(folded, "plain");
			expect(fs.statSync(target, { bigint: true }).ino).toBe(fs.statSync(folded, { bigint: true }).ino);
			expect(commitOrdinaryOutput(admitted(target), () => replaceFile(target, "output"))).toBe("replaced");
			expect(fs.readFileSync(folded, "utf8")).toBe("output");
			expect(fs.readFileSync(path.join(unit, "notes.md"), "utf8")).toBe("note");
		} else {
			expect(fs.statSync(target).ino).toBe(fs.statSync(path.join(unit, "notes.md")).ino);
			expect(refusalOf(target)).toMatchObject({ kind: "protected", entry: "local-root" });
		}

		// Controls: the same links spelled without `..` are refused, and `..` with no link before it is ordinary output.
		const hop1 = path.join(plain, "hop");
		fs.symlinkSync(path.join(dir, NS_DIR, "tmp"), hop1, "dir");
		expect(refusalOf(path.join(hop1, "registry"))).toMatchObject({ kind: "protected", entry: "ns-metadata" });
		expect(refusalOf(path.join(hop, "notes.md"))).toMatchObject({ kind: "protected", entry: "local-root" });
		fs.mkdirSync(path.join(plain, "sub"));
		const ok = [plain, "sub", "..", "ok.txt"].join(path.sep);
		expect(commitOrdinaryOutput(admitted(ok), () => replaceFile(ok, "ok"))).toBe("replaced");
		expect(fs.readFileSync(path.join(plain, "ok.txt"), "utf8")).toBe("ok");
	});
});
