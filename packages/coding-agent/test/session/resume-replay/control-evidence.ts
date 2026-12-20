import * as path from "node:path";
import { isEnoent, isRecord, readLines, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { RESUME_RECORD_MAX_BYTES } from "../../../src/session/resume-record";
import type { CompactionEntry, ResumeRecord } from "../../../src/session/session-entries";
import type { ReplayControlVerdict, ReplayManifest, ReplayTreeIdentity } from "./contracts";
import {
	REPLAY_CONTROLS,
	type ReplayControlName,
	replayControl,
	replayControlPatchFile,
	replayTreeIdentity,
} from "./controls";

/** The compactions of a build's working copy: how many hold their record, and how many left it out, by cause. */
export interface LeftOutRecords {
	compactions: number;
	records: number;
	leftOut: Record<string, number>;
	/** The 1-based ordinal of the first compaction that left its record out. */
	firstLeftOut: number | null;
}

const COMPACTION = Buffer.from('"type":"compaction"');

export async function leftOutRecords(work: string): Promise<LeftOutRecords> {
	const found: LeftOutRecords = { compactions: 0, records: 0, leftOut: {}, firstLeftOut: null };
	for await (const line of readLines(Bun.file(work).stream())) {
		// Only a compaction's line is parsed: a working copy runs to a gigabyte.
		if (!Buffer.from(line.buffer, line.byteOffset, line.byteLength).includes(COMPACTION)) continue;
		const entry = JSON.parse(new TextDecoder().decode(line)) as Partial<CompactionEntry> & { type?: string };
		if (entry.type !== "compaction") continue;
		found.compactions++;
		if (entry.resume) found.records++;
		const cause = entry.resumeLeftOut?.cause;
		if (cause === undefined) continue;
		found.leftOut[cause] = (found.leftOut[cause] ?? 0) + 1;
		found.firstLeftOut ??= found.compactions;
	}
	return found;
}

/** A record gate that stopped the build: `code` names the gate, and `k` the compaction it stopped at. */
export class ReplayBuildStop extends Error {
	constructor(
		readonly code: "record-exact-refusal" | "record-not-whole" | `record-left-out-${string}`,
		readonly k: number,
	) {
		super(`Replay build stopped at compaction ${k}: ${code}`);
		this.name = "ReplayBuildStop";
	}
}

/**
 * The build's gate on compaction `k`: its record build was refused as not exact nowhere (`refusals`), and it holds its
 * whole record with its id set within the writer's cap instead of `resumeLeftOut`. Returns that record; a failed gate
 * stops the build with the gate's code, a left-out record's naming its cause.
 */
export function heldReplayRecord(k: number, written: CompactionEntry, refusals: number): ResumeRecord {
	if (refusals > 0) throw new ReplayBuildStop("record-exact-refusal", k);
	if (written.resumeLeftOut) throw new ReplayBuildStop(`record-left-out-${written.resumeLeftOut.cause}`, k);
	const record = written.resume;
	if (!record?.ids || Buffer.byteLength(stringifyDeepJson(record) ?? "null", "utf8") > RESUME_RECORD_MAX_BYTES)
		throw new ReplayBuildStop("record-not-whole", k);
	return record;
}

/** What a build of one exported session records about itself, digests and counts only. */
export interface ReplayBuildReceipt {
	version: 1;
	/** OMP_TEST_REPLAY_CONTROL as the build read it; empty for a build with no control. */
	control: string;
	/** The fork whose harness built the records, and the Legion tree whose plugins it loaded. */
	trees: { fork: ReplayTreeIdentity; legion: ReplayTreeIdentity };
	/** The exported prefix the build read, as its input names it. */
	source: { bytes: number; entries: number; sha256: string };
	/** The working copy as the build left it; null where the build stopped before writing one. */
	work: { bytes: number; sha256: string } | null;
	/** The working copy's compactions, by record and by left-out cause; null where there is no working copy. */
	records: LeftOutRecords | null;
	/** The sha256 of the manifest the build wrote; null where it stopped first. */
	manifestDigest: string | null;
	/** The record gate that stopped the build (`ReplayBuildStop.code`), `build-failed` for any other stop, or null. */
	failure: string | null;
	/** sha256 of JSON.stringify of the receipt without this field. */
	receiptDigest: string;
}

function sha256(value: string | Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

/**
 * Writes the build's receipt to `<runDir>/build-receipt.json`: the prefix it read, the trees it ran, the working copy
 * it left with its compactions by record and by left-out cause, its manifest's digest where it wrote one, and the gate
 * that stopped it. The build writes it when it ends, finished or stopped, so a control's left-out records come from the
 * build that left them out.
 */
export async function writeReplayBuildReceipt(input: {
	runDir: string;
	source: { bytes: number; entries: number; sha256: string };
	work: string;
	legionRoot: string;
	outcome: { manifest: ReplayManifest } | { error: unknown };
}): Promise<ReplayBuildReceipt> {
	let work: ReplayBuildReceipt["work"] = null;
	let records: LeftOutRecords | null = null;
	try {
		const hasher = new Bun.CryptoHasher("sha256");
		let bytes = 0;
		for await (const chunk of Bun.file(input.work).stream()) {
			hasher.update(chunk);
			bytes += chunk.byteLength;
		}
		work = { bytes, sha256: hasher.digest("hex") };
		records = await leftOutRecords(input.work);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const { outcome } = input;
	const body: Omit<ReplayBuildReceipt, "receiptDigest"> = {
		version: 1,
		control: replayControl(process.env.OMP_TEST_REPLAY_CONTROL),
		trees: { fork: await replayTreeIdentity(import.meta.dir), legion: await replayTreeIdentity(input.legionRoot) },
		source: input.source,
		work,
		records,
		manifestDigest: "manifest" in outcome ? sha256(JSON.stringify(outcome.manifest)) : null,
		failure:
			"manifest" in outcome ? null : outcome.error instanceof ReplayBuildStop ? outcome.error.code : "build-failed",
	};
	const receipt = { ...body, receiptDigest: sha256(JSON.stringify(body)) };
	await Bun.write(path.join(input.runDir, "build-receipt.json"), JSON.stringify(receipt));
	return receipt;
}

/**
 * The fork-commit control's verdict from its builds' receipts. For each of the two replayed sessions: the build on
 * the control commit's tree (that commit verified against its patch, the trees otherwise clean) stopped at the first
 * compaction that left its record out, for `states`, its only left-out cause; and the same session's build on the tree
 * that commit was made on, with the same Legion tree and no control, wrote its manifest with every record held. Any
 * other stop of a control build, or a missing build, leaves the control uncounted.
 */
export function forkControlVerdict(
	name: ReplayControlName,
	sessions: readonly { bytes: number; entries: number; sha256: string }[],
	receipts: readonly ReplayBuildReceipt[],
	patchSha256: string,
): ReplayControlVerdict {
	const spec = REPLAY_CONTROLS[name];
	const verdict: ReplayControlVerdict = {
		name,
		predicted: spec.predicted,
		predictedCount: 0,
		consequent: {},
		other: [],
		counted: false,
	};
	const fail = (code: string, session?: string): void => {
		verdict.other.push({ code, stop: -1, ...(session !== undefined && { path: `/sessions/${session}` }) });
	};
	if (spec.mechanism !== "fork-commit") fail("control-mechanism-invalid");
	if (new Set(sessions.map(session => session.sha256)).size !== 2) fail("control-sessions-incomplete");
	const bound = receipts.filter(receipt => {
		const { receiptDigest: digest, ...body } = receipt;
		const valid = receipt.version === 1 && digest === sha256(JSON.stringify(body));
		if (!valid) fail("build-receipt-binding-invalid");
		return valid;
	});
	for (const session of sessions) {
		const builds = bound.filter(
			receipt =>
				receipt.source.sha256 === session.sha256 &&
				receipt.source.bytes === session.bytes &&
				receipt.source.entries === session.entries,
		);
		const controlled = builds.filter(receipt => receipt.control === name);
		const original = builds.filter(receipt => receipt.control === "");
		if (controlled.length !== 1) {
			fail("control-build-missing-or-duplicate", session.sha256);
			continue;
		}
		const build = controlled[0]!;
		const { fork, legion } = build.trees;
		if (fork.control?.name !== name) fail("control-commit-missing", session.sha256);
		else if (fork.control.patch !== "verified" || fork.control.patchSha256 !== patchSha256)
			fail("control-patch-unverified", session.sha256);
		if (fork.commit === null || !fork.clean || legion.commit === null || !legion.clean)
			fail("control-tree-unclean", session.sha256);
		if (legion.control !== null) fail("control-commit-unexpected", session.sha256);
		const records = build.records;
		if (
			build.failure === spec.predicted &&
			records !== null &&
			records.firstLeftOut === records.compactions &&
			Object.keys(records.leftOut).join() === "states"
		)
			verdict.predictedCount++;
		else fail(build.failure ?? "control-predicted-code-missing", session.sha256);
		const baseline = original.filter(
			receipt =>
				receipt.trees.fork.commit !== null &&
				receipt.trees.fork.commit === fork.control?.base &&
				receipt.trees.fork.clean &&
				receipt.trees.fork.control === null &&
				JSON.stringify(receipt.trees.legion) === JSON.stringify(legion),
		);
		if (baseline.length !== 1) fail("control-baseline-missing", session.sha256);
		else {
			const held = baseline[0]!;
			if (
				held.failure !== null ||
				held.manifestDigest === null ||
				held.records === null ||
				held.records.records !== held.records.compactions ||
				Object.keys(held.records.leftOut).length > 0
			)
				fail("control-baseline-unclean", session.sha256);
		}
	}
	verdict.counted = verdict.predictedCount === sessions.length && sessions.length > 0 && verdict.other.length === 0;
	return verdict;
}

// Usage: OMP_TEST_REPLAY_CONTROL=memory-transcript-17195b0b bun control-evidence.ts --input <replay input>...
//   --receipt <build-receipt.json>...
// Each replay input (OMP_TEST_REPLAY_INPUT) names one replayed session's exported prefix; each receipt is one build's,
// the control's on its scratch copy and the switch-off one on the original tree. Prints the control verdict, digests
// and counts only.
if (import.meta.main) {
	const files: Record<"--input" | "--receipt", string[]> = { "--input": [], "--receipt": [] };
	const args = process.argv.slice(2);
	for (let index = 0; index < args.length; index += 2) {
		const flag = args[index];
		const file = args[index + 1];
		if ((flag !== "--input" && flag !== "--receipt") || !file) throw new Error("control-evidence-arguments-invalid");
		files[flag].push(file);
	}
	const control = replayControl(process.env.OMP_TEST_REPLAY_CONTROL);
	if (control === "" || REPLAY_CONTROLS[control].mechanism !== "fork-commit")
		throw new Error("control-evidence-arguments-invalid");
	const sessions: { bytes: number; entries: number; sha256: string }[] = [];
	for (const file of files["--input"]) {
		const input: unknown = await Bun.file(file).json();
		const expected = isRecord(input) && isRecord(input.expected) ? input.expected : undefined;
		if (
			typeof expected?.bytes !== "number" ||
			typeof expected.entries !== "number" ||
			typeof expected.sha256 !== "string"
		)
			throw new Error("control-evidence-input-invalid");
		sessions.push({ bytes: expected.bytes, entries: expected.entries, sha256: expected.sha256 });
	}
	const receipts: ReplayBuildReceipt[] = [];
	for (const file of files["--receipt"]) receipts.push((await Bun.file(file).json()) as ReplayBuildReceipt);
	const patchSha256 = sha256(await Bun.file(replayControlPatchFile(control)).bytes());
	const verdict = forkControlVerdict(control, sessions, receipts, patchSha256);
	process.stdout.write(`${JSON.stringify(verdict)}\n`);
	process.exitCode = verdict.counted ? 0 : 1;
}
