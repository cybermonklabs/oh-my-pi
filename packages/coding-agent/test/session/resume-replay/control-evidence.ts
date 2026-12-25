import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, isRecord, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { RESUME_RECORD_MAX_BYTES } from "../../../src/session/resume-record";
import type { CompactionEntry, ResumeRecord } from "../../../src/session/session-entries";
import type { ReplayControlVerdict, ReplayManifest, ReplayTreeIdentity } from "./contracts";
import {
	REPLAY_CONTROLS,
	type ReplayControlName,
	type ReplayControlSpec,
	type ReplayWritersGate,
	replayControl,
	replayControlPatchFile,
	replayTreeIdentity,
} from "./controls";

/**
 * The compactions of a build's working copy: how many hold their record, how many of those lack its id set, which hold
 * neither a record nor a mark, and how many left it out, by cause.
 */
export interface LeftOutRecords {
	compactions: number;
	records: number;
	/** The compactions whose record was written without its id set. */
	idsDropped: number;
	/** The 1-based ordinal of the first compaction whose record was written without its id set. */
	firstIdsDropped: number | null;
	/** The 1-based ordinals of the compactions written with neither a record nor `resumeLeftOut`. */
	unmarked: number[];
	leftOut: Record<string, number>;
	/** The 1-based ordinal of the first compaction that left its record out. */
	firstLeftOut: number | null;
}

/** A working copy's size and SHA-256, and its compactions by record and by left-out cause. */
export interface WorkCopyReading {
	bytes: number;
	sha256: string;
	records: LeftOutRecords;
}

const COMPACTION = Buffer.from('"type":"compaction"');
const COLLECT_EVERY_BYTES = 128 << 20;

/**
 * Reads a working copy once in `chunkBytes` reads. A working copy runs to a gigabyte beside a build that already holds
 * gigabytes, so only a line a read splits is copied. With `checkLines` it refuses the copy unless each line is a whole
 * JSON record with a type, and with an id unless it is a title. Without it, only a compaction's line is decoded, and a
 * last line with no newline is read when it parses and skipped when it does not, since a whole record ends with its
 * newline: a receipt still reads a copy that a failed write left cut.
 */
export function readWorkCopy(work: string, options: { checkLines: boolean; chunkBytes?: number }): WorkCopyReading {
	const { checkLines, chunkBytes = 1 << 20 } = options;
	const records: LeftOutRecords = {
		compactions: 0,
		records: 0,
		idsDropped: 0,
		firstIdsDropped: null,
		unmarked: [],
		leftOut: {},
		firstLeftOut: null,
	};
	let start = 0;
	const check = (line: Buffer, cut = false) => {
		if (!checkLines && !line.includes(COMPACTION)) return;
		let entry: unknown;
		try {
			entry = JSON.parse(line.toString("utf8"));
		} catch {
			if (cut) return;
			throw new Error(`Invalid working-copy JSON line at byte ${start}`);
		}
		if (checkLines && (!isRecord(entry) || typeof entry.type !== "string"))
			throw new Error(`Invalid working-copy record at byte ${start}`);
		if (!isRecord(entry)) return;
		if (checkLines && entry.type !== "title" && (typeof entry.id !== "string" || entry.id === ""))
			throw new Error(`Working-copy record lacks identity at byte ${start}`);
		if (entry.type !== "compaction") return;
		const compaction = entry as Partial<CompactionEntry>;
		records.compactions++;
		if (compaction.resume) {
			records.records++;
			if (!compaction.resume.ids) {
				records.idsDropped++;
				records.firstIdsDropped ??= records.compactions;
			}
		}
		if (!compaction.resume && !compaction.resumeLeftOut) records.unmarked.push(records.compactions);
		const cause = compaction.resumeLeftOut?.cause;
		if (cause === undefined) return;
		records.leftOut[cause] = (records.leftOut[cause] ?? 0) + 1;
		records.firstLeftOut ??= records.compactions;
	};
	const hasher = new Bun.CryptoHasher("sha256");
	const chunk = Buffer.allocUnsafe(chunkBytes);
	let split: Buffer[] = [];
	let bytes = 0;
	let uncollected = 0;
	const descriptor = fs.openSync(work, "r");
	try {
		for (;;) {
			const read = fs.readSync(descriptor, chunk, 0, chunkBytes, null);
			if (read === 0) break;
			const input = chunk.subarray(0, read);
			hasher.update(input);
			bytes += read;
			let from = 0;
			for (let newline = input.indexOf(10); newline !== -1; newline = input.indexOf(10, from)) {
				const tail = input.subarray(from, newline);
				const line = split.length > 0 ? Buffer.concat([...split, tail]) : tail;
				check(line);
				start += line.length + 1;
				split = [];
				from = newline + 1;
			}
			if (from < read) split.push(Buffer.from(input.subarray(from)));
			uncollected += read;
			// Beside the build's gigabytes, a checked read without collections raised the process's RSS by 1.3 GiB; in a
			// process of its own the same read raised it by under 100 MiB.
			if (checkLines && uncollected >= COLLECT_EVERY_BYTES) {
				Bun.gc(true);
				uncollected = 0;
			}
		}
		if (split.length > 0 && checkLines) throw new Error(`Working copy ends within a line at byte ${start}`);
		if (split.length > 0) check(Buffer.concat(split), true);
	} finally {
		fs.closeSync(descriptor);
	}
	return { bytes, sha256: hasher.digest("hex"), records };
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

/** The memory ranges the memory transcript refused for one read, in bytes, and that read's limit. */
export interface ReplayReadLimit {
	bytes: number;
	limit: number;
}

/** A compaction `k` a fork-commit control's build carried past for the read limit it passed. */
export interface ReplayReadLimitDrop extends ReplayReadLimit {
	k: number;
}

/**
 * The build's gate on compaction `k` under control `control`: its record build was refused as not exact nowhere
 * (`refusals`), and it holds its whole record within the writer's cap instead of `resumeLeftOut`, with its id set
 * except in a fork-commit control's build, whose fault makes the writer drop records' id sets before it leaves one out
 * (controls.ts `record-ids-dropped`). Returns that record; a failed gate stops the build with the gate's code, a
 * left-out record's naming its cause. A fork-commit control's build alone also carries past a compaction written with
 * neither a record nor a mark where the memory transcript refused its ranges for passing one read's limit
 * (`readLimit`, its warning at `k`): that read guard marks nothing, since its limit bounds every later build of the
 * record too. The gate returns that drop (controls.ts `record-read-limit-dropped`).
 */
export function heldReplayRecord(
	k: number,
	written: CompactionEntry,
	refusals: number,
	control: ReplayControlName | "",
	readLimit?: ReplayReadLimit,
): ResumeRecord | ReplayReadLimitDrop {
	if (refusals > 0) throw new ReplayBuildStop("record-exact-refusal", k);
	if (written.resumeLeftOut) throw new ReplayBuildStop(`record-left-out-${written.resumeLeftOut.cause}`, k);
	const record = written.resume;
	const forkCommit = control !== "" && REPLAY_CONTROLS[control].mechanism === "fork-commit";
	if (!record && forkCommit && readLimit && readLimit.bytes > readLimit.limit)
		return { k, bytes: readLimit.bytes, limit: readLimit.limit };
	if (
		!record ||
		(!record.ids && !forkCommit) ||
		Buffer.byteLength(stringifyDeepJson(record) ?? "null", "utf8") > RESUME_RECORD_MAX_BYTES
	)
		throw new ReplayBuildStop("record-not-whole", k);
	return record;
}

/** What a build of one exported session records about itself, digests and counts only. */
export interface ReplayBuildReceipt {
	version: 1;
	/** OMP_TEST_REPLAY_CONTROL as the build read it; empty for a build with no control. */
	control: string;
	/** What run.sh's writers gate came to before the build (controls.ts `replayWritersGate`). */
	writersGate: ReplayWritersGate;
	/** The fork whose harness built the records, and the Legion tree whose plugins it loaded. */
	trees: { fork: ReplayTreeIdentity; legion: ReplayTreeIdentity };
	/** The exported prefix the build read, as its input names it. */
	source: { bytes: number; entries: number; sha256: string };
	/** The working copy as the build left it; null where the build stopped before writing one. */
	work: { bytes: number; sha256: string } | null;
	/** The working copy's compactions, by record and by left-out cause; null where there is no working copy. */
	records: LeftOutRecords | null;
	/** The compactions the build carried past for the memory transcript's read limit (`heldReplayRecord`). */
	readLimitDrops: ReplayReadLimitDrop[];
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
 * Writes the build's receipt to `<runDir>/build-receipt.json`: the prefix it read, the trees it ran, what the writers
 * gate came to, the working copy it left with its compactions by record and by left-out cause, the compactions it
 * carried past for their read limit, its manifest's digest where it wrote one, and the gate that stopped it. The build
 * writes it when it ends, finished or stopped, so a control's left-out records come from the build that left them out.
 */
export async function writeReplayBuildReceipt(input: {
	runDir: string;
	source: { bytes: number; entries: number; sha256: string };
	work: string;
	legionRoot: string;
	writersGate: ReplayWritersGate;
	readLimitDrops: ReplayReadLimitDrop[];
	outcome: { manifest: ReplayManifest } | { error: unknown };
}): Promise<ReplayBuildReceipt> {
	let work: ReplayBuildReceipt["work"] = null;
	let records: LeftOutRecords | null = null;
	try {
		const reading = readWorkCopy(input.work, { checkLines: false });
		work = { bytes: reading.bytes, sha256: reading.sha256 };
		records = reading.records;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const { outcome } = input;
	const body: Omit<ReplayBuildReceipt, "receiptDigest"> = {
		version: 1,
		control: replayControl(process.env.OMP_TEST_REPLAY_CONTROL),
		writersGate: input.writersGate,
		trees: { fork: await replayTreeIdentity(import.meta.dir), legion: await replayTreeIdentity(input.legionRoot) },
		source: input.source,
		work,
		records,
		readLimitDrops: input.readLimitDrops,
		manifestDigest: "manifest" in outcome ? sha256(JSON.stringify(outcome.manifest)) : null,
		failure:
			"manifest" in outcome ? null : outcome.error instanceof ReplayBuildStop ? outcome.error.code : "build-failed",
	};
	const receipt = { ...body, receiptDigest: sha256(JSON.stringify(body)) };
	await Bun.write(path.join(input.runDir, "build-receipt.json"), JSON.stringify(receipt));
	return receipt;
}

const RECORD_IDS_DROPPED = "record-ids-dropped";
const RECORD_READ_LIMIT_DROPPED = "record-read-limit-dropped";

/** The fork-commit control's verdict, with what its builds wrote without their records' id sets or carried past. */
export interface ForkControlVerdict extends ReplayControlVerdict {
	/**
	 * By session sha256: the 1-based ordinal of the first compaction whose record its control build wrote without its
	 * id set; null where it wrote none, or where the session has no single control build.
	 */
	firstIdsDropped: Record<string, number | null>;
	/**
	 * By session sha256: the first compaction its control build carried past for the memory transcript's read limit,
	 * with the bytes and the limit; null where it carried none, or where the session has no single control build.
	 */
	firstReadLimitDropped: Record<string, ReplayReadLimitDrop | null>;
}

/**
 * The fork-commit control's verdict from its builds' receipts. For each of the two replayed sessions: the build on
 * the control commit's tree (that commit verified against its patch, the trees otherwise clean) stopped at the first
 * compaction that left its record out, for `states`, its only left-out cause. Each record it wrote without its id set
 * and each compaction it carried past for its read limit (bytes over the limit) came before that compaction, counted
 * as the control's declared `record-ids-dropped` and `record-read-limit-dropped`, and its working copy holds no other
 * compaction with neither a record nor a mark. The same session's build on the tree that commit was made on, with the
 * same Legion tree and no control, passed the writers gate and wrote its manifest with every record held whole with
 * its id set. Any other stop of a control build, or a missing build, leaves the control uncounted.
 */
export function forkControlVerdict(
	name: ReplayControlName,
	sessions: readonly { bytes: number; entries: number; sha256: string }[],
	receipts: readonly ReplayBuildReceipt[],
	patchSha256: string,
): ForkControlVerdict {
	const spec: ReplayControlSpec = REPLAY_CONTROLS[name];
	const verdict: ForkControlVerdict = {
		name,
		predicted: spec.predicted,
		predictedCount: 0,
		consequent: {},
		other: [],
		counted: false,
		firstIdsDropped: {},
		firstReadLimitDropped: {},
	};
	const fail = (code: string, session?: string): void => {
		verdict.other.push({ code, stop: -1, ...(session !== undefined && { path: `/sessions/${session}` }) });
	};
	/** Counts `count` of the consequent `code` where the control declares it, and fails it otherwise. */
	const consequent = (code: string, count: number, session: string): void => {
		if (count === 0) return;
		if (spec.consequent.some(item => item.code === code))
			verdict.consequent[code] = (verdict.consequent[code] ?? 0) + count;
		else fail(code, session);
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
		const build = controlled.length === 1 ? controlled[0]! : undefined;
		verdict.firstIdsDropped[session.sha256] = build?.records?.firstIdsDropped ?? null;
		verdict.firstReadLimitDropped[session.sha256] = build?.readLimitDrops[0] ?? null;
		if (!build) {
			fail("control-build-missing-or-duplicate", session.sha256);
			continue;
		}
		const { fork, legion } = build.trees;
		if (fork.control?.name !== name) fail("control-commit-missing", session.sha256);
		else if (fork.control.patch !== "verified" || fork.control.patchSha256 !== patchSha256)
			fail("control-patch-unverified", session.sha256);
		if (fork.commit === null || !fork.clean || legion.commit === null || !legion.clean)
			fail("control-tree-unclean", session.sha256);
		if (legion.control !== null) fail("control-commit-unexpected", session.sha256);
		const records = build.records;
		const drops = build.readLimitDrops;
		if (records !== null && JSON.stringify(records.unmarked) !== JSON.stringify(drops.map(drop => drop.k)))
			fail("record-unmarked-not-read-limit-drop", session.sha256);
		const leftOutAt = records?.firstLeftOut ?? null;
		if (
			build.failure === spec.predicted &&
			records !== null &&
			leftOutAt === records.compactions &&
			Object.keys(records.leftOut).join() === "states" &&
			(records.firstIdsDropped === null || records.firstIdsDropped < leftOutAt) &&
			drops.every(drop => drop.bytes > drop.limit && drop.k < leftOutAt)
		) {
			verdict.predictedCount++;
			consequent(RECORD_IDS_DROPPED, records.idsDropped, session.sha256);
			consequent(RECORD_READ_LIMIT_DROPPED, drops.length, session.sha256);
		} else fail(build.failure ?? "control-predicted-code-missing", session.sha256);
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
			if (held.writersGate !== "passed") fail("control-baseline-writers-gate-not-passed", session.sha256);
			if (
				held.failure !== null ||
				held.manifestDigest === null ||
				held.records === null ||
				held.records.records !== held.records.compactions ||
				held.records.idsDropped !== 0 ||
				held.readLimitDrops.length !== 0 ||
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
// the control's on its scratch copy and the switch-off one on the original tree. Prints the control verdict with each
// session's first compaction its control build wrote without the record's id set and the first it carried past for its
// read limit, with the bytes and the limit (null where none): digests, ordinals and counts only.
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
