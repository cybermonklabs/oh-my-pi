/**
 * Design N's control on a case-folding directory: two processes, the first using an absent case alias, the second
 * attempting a competing gate and publication. It needs a real case-folding directory, which the test pods cannot
 * mount: `OMP_TEST_CASEFOLD_DIR` names one (an ext4 casefold mount on the platform runner). Unset, the row skips.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createInitializedDirectory,
	type FamilyRef,
	isRefusal,
	NS_DIR,
	resolveFamily,
	tryWithGates,
} from "../../../src/session/journal-ns";
import { domainUnderGate } from "../../../src/session/journal-ns/gates";
import { defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import { allocationLines, spawnNsChild, testAnchor } from "../../helpers/journal-ns";

const CASEFOLD_DIR = process.env.OMP_TEST_CASEFOLD_DIR;
if (!CASEFOLD_DIR) console.log("skip: OMP_TEST_CASEFOLD_DIR unset");

function family(target: string): FamilyRef {
	const resolved = resolveFamily(target, "mutate");
	if (isRefusal(resolved)) throw new Error(`${target} did not resolve: ${JSON.stringify(resolved)}`);
	return resolved;
}

describe("journal-ns on a case-folding directory", () => {
	it.skipIf(!CASEFOLD_DIR)(
		"two processes on a case-folding directory: an absent case alias holds the gate and the slot, and the other spelling is busy or occupied",
		async () => {
			const root = fs.mkdtempSync(path.join(CASEFOLD_DIR!, "omp-ns-casefold-"));
			try {
				// The directory must fold names, or this row proves nothing.
				fs.writeFileSync(path.join(root, "Probe"), "");
				const probe = fs.statSync(path.join(root, "Probe"), { bigint: true });
				const alias = fs.statSync(path.join(root, "PROBE"), { bigint: true, throwIfNoEntry: false });
				expect(alias?.ino).toBe(probe.ino);

				testAnchor();
				const sess = createInitializedDirectory(path.join(root, "Sess"), "sessions");
				expect(sess).toMatchObject({ state: "ready", namePolicy: "ascii-fold" });
				const other = createInitializedDirectory(path.join(root, "Other"), "sessions");
				expect(other).toMatchObject({ state: "ready" });

				const alphaBytes = '{"type":"session","id":"alpha"}\n';
				const stageA = path.join(root, "stage-a");
				fs.writeFileSync(stageA, alphaBytes);
				const release = path.join(root, "release-a");
				// Process A: through the absent alias SESS, allocate the slot and publish Alpha.jsonl, then hold the gate.
				const processA = spawnNsChild(`
const fam = ns.resolveFamily(${JSON.stringify(path.join(root, "SESS", "Alpha.jsonl"))}, "mutate");
if (ns.isRefusal(fam)) { say(fam); process.exit(0); }
say(ns.tryWithGates([fam], gates => {
	const slot = nsDomain.allocateSlot(nsGates.domainUnderGate(gates, fam), fam.slotKey);
	nsNative.journalNsNative().renameNoReplace(${JSON.stringify(stageA)}, fam.path);
	say({ slot, slotKey: fam.slotKey });
	holdUntilFile(${JSON.stringify(release)});
	return "released";
}));`);
				let released = false;
				try {
					expect(await processA.next()).toMatchObject({
						slotKey: "alpha.jsonl",
						slot: { slotKey: "alpha.jsonl" },
					});

					// Process B (this one): the other spelling is the same slot and its gate is busy.
					const busySpelling = family(path.join(root, "sess", "ALPHA.jsonl"));
					expect(busySpelling.slotKey).toBe("alpha.jsonl");
					expect(tryWithGates([busySpelling], () => "ran")).toEqual({
						kind: "busy",
						path: path.join(root, "sess"),
					});
					// Control: a different physical directory does not contend.
					expect(tryWithGates([family(path.join(root, "Other", "x.jsonl"))], () => "ran")).toBe("ran");

					fs.writeFileSync(release, "");
					released = true;
					expect(await processA.next()).toBe("released");
				} finally {
					if (!released) fs.writeFileSync(release, "");
					expect(await processA.finish()).toBe(0);
				}

				// After A releases: B's publication at a third spelling is occupied, in A's one slot.
				const late = family(path.join(root, "sess", "alpha.JSONL"));
				expect(late).toMatchObject({ entry: "journal", slotKey: "alpha.jsonl" });
				const stageB = path.join(root, "stage-b");
				fs.writeFileSync(stageB, '{"type":"session","id":"beta"}\n');
				const outcome = tryWithGates([late], gates => {
					const slot = domainUnderGate(gates, late).slots.get(late.slotKey);
					try {
						defaultJournalNsNative.renameNoReplace(stageB, late.path);
						return { published: true, slot };
					} catch (error) {
						if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
						return { kind: "occupied", path: late.path, slot };
					}
				});
				expect(outcome).toMatchObject({ kind: "occupied", slot: { slotKey: "alpha.jsonl" } });
				expect(fs.readFileSync(path.join(root, "Sess", "Alpha.jsonl"), "utf8")).toBe(alphaBytes);
				expect(fs.readdirSync(path.join(root, "Sess")).filter(name => name !== NS_DIR)).toEqual(["Alpha.jsonl"]);
				expect(allocationLines(path.join(root, "Sess"))).toHaveLength(1);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
