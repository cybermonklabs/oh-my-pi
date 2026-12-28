/**
 * Design N's control on a case-folding directory: two processes, the first using an absent case alias, the second
 * attempting a competing gate and publication. It needs a real case-folding directory, which the test pods cannot
 * mount: `OMP_TEST_CASEFOLD_DIR` names one. sami-checks' coding-agent shards mount an ext4 casefold directory for it
 * (`.github/sami-checks/fold.sh`). Unset, the row skips.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createInitializedDirectory,
	createStage,
	type FamilyRef,
	isRefusal,
	NS_DIR,
	publishAbsent,
	releaseStage,
	reserveSessionId,
	resolveFamily,
	sealStageSync,
	tryWithGates,
} from "../../../src/session/journal-ns";
import { domainUnderGate } from "../../../src/session/journal-ns/gates";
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
				const release = path.join(root, "release-a");
				// Process A: through the absent alias SESS, publish Alpha.jsonl (allocating its slot), then hold the gate.
				const processA = spawnNsChild(`
const fam = ns.resolveFamily(${JSON.stringify(path.join(root, "SESS", "Alpha.jsonl"))}, "mutate");
if (ns.isRefusal(fam)) { say(fam); process.exit(0); }
const reservation = reserveOrStop("alpha");
const stage = ns.createStage(fam);
fs.writeSync(stage.fd, ${JSON.stringify(alphaBytes)});
const sealed = ns.sealStageSync(stage);
say(ns.tryWithGates([fam], gates => {
	const receipt = ns.publishAbsent(gates, fam, sealed, { kind: "journal", sessionId: "alpha", reservation, reason: "create" });
	say({ receipt, slot: nsGates.domainUnderGate(gates, fam).slots.get(fam.slotKey), slotKey: fam.slotKey });
	holdUntilFile(${JSON.stringify(release)});
	return "released";
}));`);
				let released = false;
				try {
					expect(await processA.next()).toMatchObject({
						receipt: { path: path.join(root, "SESS", "Alpha.jsonl") },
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
				const reservation = reserveSessionId("beta");
				if (isRefusal(reservation)) throw new Error(`beta not reserved: ${JSON.stringify(reservation)}`);
				const stage = createStage(late);
				if (isRefusal(stage)) throw new Error(`no stage: ${JSON.stringify(stage)}`);
				fs.writeSync(stage.fd, '{"type":"session","id":"beta"}\n');
				const sealed = sealStageSync(stage);
				if (isRefusal(sealed)) throw new Error(`not sealed: ${JSON.stringify(sealed)}`);
				const outcome = tryWithGates([late], gates => ({
					published: publishAbsent(gates, late, sealed, {
						kind: "journal",
						sessionId: "beta",
						reservation,
						reason: "create",
					}),
					slot: domainUnderGate(gates, late).slots.get(late.slotKey),
				}));
				releaseStage(sealed);
				reservation.release();
				expect(outcome).toMatchObject({
					published: { kind: "occupied", path: path.join(root, "sess", "alpha.JSONL") },
					slot: { slotKey: "alpha.jsonl" },
				});
				expect(fs.readFileSync(path.join(root, "Sess", "Alpha.jsonl"), "utf8")).toBe(alphaBytes);
				expect(fs.readdirSync(path.join(root, "Sess")).filter(name => name !== NS_DIR)).toEqual(["Alpha.jsonl"]);
				expect(allocationLines(path.join(root, "Sess"))).toHaveLength(1);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
