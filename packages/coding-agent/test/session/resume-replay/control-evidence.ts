import { readLines } from "@oh-my-pi/pi-utils";
import type { CompactionEntry } from "../../../src/session/session-entries";
import { REPLAY_CONTROLS, replayControl, replayTreeIdentity } from "./controls";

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

// A fork-commit control fails the build itself, which stops at its first compaction without a record: this reads its
// working copy (`<runDir>/work/session.jsonl`) and prints counts, causes and the tree, never session content.
if (import.meta.main) {
	const work = process.argv[2];
	const control = replayControl(process.env.OMP_TEST_REPLAY_CONTROL);
	if (!work || control === "" || REPLAY_CONTROLS[control].mechanism !== "fork-commit")
		throw new Error("control-evidence-arguments-invalid");
	const found = await leftOutRecords(work);
	const fork = await replayTreeIdentity(import.meta.dir);
	const predicted = REPLAY_CONTROLS[control].predicted;
	const code = (found.leftOut.states ?? 0) > 0 ? predicted : "control-predicted-code-missing";
	const counted = code === predicted && fork.control?.name === control;
	process.stdout.write(`${JSON.stringify({ control, fork, ...found, code, counted })}\n`);
	process.exitCode = counted ? 0 : 1;
}
