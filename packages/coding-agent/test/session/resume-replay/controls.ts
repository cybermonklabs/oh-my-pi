import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { ReplayControlPatchCheck, ReplayRunIdentity, ReplayTreeIdentity } from "./contracts";
import { replayDiagnose } from "./services";

/** How a control plants its fault. */
export type ReplayControlMechanism =
	/** The partial way's process changes the product path through its preload (`ReplayProcessInput.control`). */
	| "switch"
	/** The processes run unchanged; the compaction proof reads a changed stored copy. */
	| "proof"
	/** A local commit in a scratch copy of the Legion tree whose plugins the build and the replay load (prepare-control.sh). */
	| "legion-commit"
	/** A local commit in a scratch clone of this fork whose harness and CLI the build runs (prepare-control.sh). */
	| "fork-commit";

/** A failure a control's fault causes besides its predicted one, through the same storage call, fetch or proof. */
export interface ReplayConsequentCode {
	code: string;
	/** How the fault causes it. */
	cause: string;
	/**
	 * Where it may fire: on a call the predicted code names (`same-call`, the default); on another storage call that
	 * issued no database statement and yielded only bytes of the parts the predicted code's statement returned
	 * (`predicted-parts`); or, naming no call, on the partial way's compaction proof of a stop whose partial way's
	 * accounting is of that stop and holds only the predicted code and declared codes that count on their own calls
	 * (`accounting-stop`); or, naming no call, on a stop that compared both ways outside a process smoke and whose
	 * proof was found, matched its digests and failed only by the control's fault: by the predicted code on the partial
	 * way once for each item with a proof and never on the full way, or by one `compaction-accounting-failed` of the
	 * partial way that counts (`stop-proof`); or, naming no call, on a stop whose counted whole reads hold a history
	 * load the control's reducer's typed error caused, begun before the turn's append, which made no storage read after
	 * it, and whose switch-off run streamed its append from storage (`fence-load`).
	 */
	on?: "same-call" | "predicted-parts" | "accounting-stop" | "stop-proof" | "fence-load";
}

export interface ReplayControlSpec {
	mechanism: ReplayControlMechanism;
	/** The failure code of the rule the control names; a control run without it fails `control-predicted-code-missing`. */
	predicted: string;
	/** The reducer a scratch-copy control leaves undeclared, whose readers' typed error starts the fence's history load. */
	reducer?: string;
	/** Where the check places that reducer's reader: at the open, or at the turn's first request. */
	readerPoint?: "open" | "first-request";
	/** For a fork-commit control: the files its commit restores whole from an older commit before its patch applies. */
	restored?: { commit: string; paths: readonly string[] };
	/**
	 * The stops its text needs, each stop it replays failing `control-stop-unsuitable` otherwise: a comparison stop where
	 * the final requests must stay unchanged, the stop whose held position lies before the cut where the turn's append
	 * must stream the stretch, an eligible stop where the open must begin from its cut.
	 */
	stops?: readonly ("comparison" | "held-position-before-cut" | "eligible")[];
	/** A check of the harness itself, no control of the readers check: its predicted code counts on either way or none. */
	harnessCheck?: true;
	/**
	 * The other codes the fault causes, declared before any run: one counts only where it names the same storage call
	 * or fetch as the predicted code. Any other failure fails the control run (`control-failed-other`).
	 */
	consequent: readonly ReplayConsequentCode[];
}

const REFUSED_READ: ReplayConsequentCode = {
	code: "accounting-read-refused",
	cause: "the call fetched bytes outside its allowed ranges, so the accounting refuses it",
};

const REFUSED_FETCH: readonly ReplayConsequentCode[] = [
	REFUSED_READ,
	{
		code: "whole-read-rate",
		cause: "the accounting counts a refused call outside a Hindsight stream as a whole-session read, which makes its stop a whole-read stop",
	},
];

/** What an accounting failure does at a comparison stop: the compaction proof checks the partial way's accounting. */
const UNVERIFIED_COMPACTION: readonly ReplayConsequentCode[] = [
	{
		code: "compaction-accounting-failed",
		cause: "the compaction proof checks the partial way's accounting, which holds the control's failures",
		on: "accounting-stop",
	},
	{
		code: "receipt-comparison-incomplete",
		cause: "that failure leaves the stop's compaction unverified, which a comparison stop outside a process smoke needs",
		on: "stop-proof",
	},
];

/**
 * The controls the harness runs, by the value of OMP_TEST_REPLAY_CONTROL. Each negative control of the readers check
 * must fail with its predicted code and its declared consequences alone; `request-mismatch` and `missing-retain` check
 * the harness itself.
 */
export const REPLAY_CONTROLS = {
	"request-mismatch": {
		mechanism: "switch",
		predicted: "provider-request-mismatch",
		harnessCheck: true,
		consequent: [
			{ code: "reader-query-mismatch", cause: "the recall answer the stand-in changes is part of a reader's query" },
		],
	},
	"missing-retain": { mechanism: "switch", predicted: "retain-missing", harnessCheck: true, consequent: [] },
	"prefix-fetch-discard": {
		mechanism: "switch",
		predicted: "database-part-outside-permission",
		stops: ["comparison"],
		consequent: [...REFUSED_FETCH, ...UNVERIFIED_COMPACTION],
	},
	"page-repeat": {
		mechanism: "switch",
		stops: ["comparison"],
		predicted: "database-part-repeated-in-call",
		consequent: UNVERIFIED_COMPACTION,
	},
	"proof-stored-byte": {
		mechanism: "proof",
		predicted: "compaction-proof-recompute-mismatch",
		consequent: [
			{
				code: "receipt-comparison-incomplete",
				cause: "the proof's mismatches leave the stop's compaction unverified, which a comparison stop outside a process smoke needs",
				on: "stop-proof",
			},
		],
	},
	"legion-phase-stall-removed": {
		mechanism: "legion-commit",
		predicted: "whole-read-rate",
		reducer: "pi-legion.phase-stall",
		stops: ["eligible"],
		readerPoint: "open",
		consequent: [
			{
				code: "append-stretch-not-streamed",
				cause: "the fence's history load reads the whole session at the open, so the turn's append finds the stretch in memory and streams nothing",
				on: "fence-load",
			},
		],
	},
	"envoy-answers-removed": {
		mechanism: "legion-commit",
		predicted: "whole-read-rate",
		reducer: "pi-envoy.answers",
		stops: ["eligible"],
		readerPoint: "first-request",
		consequent: [
			{
				code: "append-stretch-not-streamed",
				cause: "the fence's history load reads the whole session at the turn's first request, so the turn's append finds the stretch in memory and streams nothing",
				on: "fence-load",
			},
		],
	},
	"memory-transcript-17195b0b": {
		mechanism: "fork-commit",
		predicted: "record-left-out-states",
		restored: {
			commit: "17195b0b8bac5724fb184e7c42121cb143d4532b",
			paths: ["packages/coding-agent/src/hindsight/memory-transcript.ts"],
		},
		consequent: [],
	},
	"hindsight-stream-from-zero": {
		mechanism: "switch",
		predicted: "yielded-range-outside-permission",
		stops: ["comparison", "held-position-before-cut"],
		consequent: [
			{
				code: "database-part-outside-permission",
				cause: "the stream's own statements return the part rows before the position, outside its stretch",
			},
			REFUSED_READ,
			{
				code: "append-stretch-not-streamed",
				cause: "the accounting names a read the position's stream only where a yield lies wholly in the stretch, and a stretch inside one part gives no such yield",
			},
			...UNVERIFIED_COMPACTION,
		],
	},
	"range-from-zero": {
		mechanism: "switch",
		predicted: "database-part-outside-permission",
		stops: ["comparison"],
		consequent: [...REFUSED_FETCH, ...UNVERIFIED_COMPACTION],
	},
	"stretch-window-twice": {
		mechanism: "switch",
		predicted: "database-stretch-part-repeated",
		stops: ["comparison", "held-position-before-cut"],
		consequent: [
			{
				code: "yielded-line-repeated",
				cause: "storage yields the second call's answer before the stream drops it, so that call yields the window's lines again",
			},
			...UNVERIFIED_COMPACTION,
		],
	},
	"walk-window-repeat": {
		mechanism: "switch",
		predicted: "open-walk-outside-terminal-window",
		stops: ["comparison"],
		consequent: [
			{
				code: "database-part-outside-permission",
				cause: "a walk call past the chain is no permitted call, so the part rows it fetches have no allowed range",
			},
			{
				code: "yielded-range-outside-permission",
				cause: "for the same reason, the bytes it yields from before the cut have no allowed range",
			},
			...REFUSED_FETCH,
			...UNVERIFIED_COMPACTION,
		],
	},
	"prefetch-session-parts": {
		mechanism: "switch",
		predicted: "database-read-join-missing",
		stops: ["comparison"],
		consequent: [
			{
				code: "database-execution-unjoined",
				cause: "the verdict joins each payload statement to a storage read, and the prefetch statement ran in none",
			},
			{
				code: "database-yielded-reconciliation",
				cause: "the walk and stretch calls yield bytes of the copy the prefetch statement returned, which no statement of theirs fetched",
				on: "predicted-parts",
			},
			...UNVERIFIED_COMPACTION,
		],
	},
	"append-stretch-undescribed": {
		mechanism: "switch",
		predicted: "append-stretch-not-streamed",
		stops: ["held-position-before-cut"],
		consequent: [
			{
				code: "whole-read-rate",
				cause: "the append's stream plan names no first line, so the stream is refused and the reducer reads every entry instead, a counted whole-session read that makes its stop a whole-read stop",
			},
		],
	},
} as const satisfies Record<string, ReplayControlSpec>;

export type ReplayControlName = keyof typeof REPLAY_CONTROLS;

/** The controls a process's preload plants. */
export type ReplaySwitchControl = {
	[Name in ReplayControlName]: (typeof REPLAY_CONTROLS)[Name]["mechanism"] extends "switch" ? Name : never;
}[ReplayControlName];

export function isReplayControl(value: string): value is ReplayControlName {
	return Object.hasOwn(REPLAY_CONTROLS, value);
}

/** OMP_TEST_REPLAY_CONTROL as a run takes it: empty for no control, else a control's name. */
export function replayControl(value: string | undefined): ReplayControlName | "" {
	if (value === undefined || value === "") return "";
	if (!isReplayControl(value)) throw new Error("replay-control-unknown");
	return value;
}

/** The control `name` plants in the partial way's process, or none for a control of another mechanism. */
export function replaySwitch(name: ReplayControlName | ""): ReplaySwitchControl | "" {
	return name !== "" && REPLAY_CONTROLS[name].mechanism === "switch" ? (name as ReplaySwitchControl) : "";
}

/** The patch a scratch-copy control's commit applies, as the harness holds it. */
export function replayControlPatchFile(name: string): string {
	return path.join(import.meta.dir, "controls", `${name}.patch`);
}

/**
 * Whether the control commit `commit` of `repo` changes exactly what its control names: its one parent is the base,
 * its `Replay-Control-Patch` trailer is the sha256 of `controls/<name>.patch`, and its tree is the base's with the
 * control's restored files and that patch applied, built in an index of its own. Trees are compared, not rendered
 * diffs, so the check holds whatever renders a diff.
 */
async function controlPatchCheck(
	repo: VcsGitRepo,
	commit: string,
	control: { name: string; patchSha256: string; parents: readonly string[] },
): Promise<ReplayControlPatchCheck> {
	if (!isReplayControl(control.name)) return "unknown-control";
	const spec: ReplayControlSpec = REPLAY_CONTROLS[control.name];
	if (spec.mechanism !== "legion-commit" && spec.mechanism !== "fork-commit") return "unknown-control";
	const base = control.parents[0];
	if (control.parents.length !== 1 || base === undefined) return "parent-mismatch";
	const patch = await Bun.file(replayControlPatchFile(control.name)).bytes();
	if (new Bun.CryptoHasher("sha256").update(patch).digest("hex") !== control.patchSha256)
		return "patch-digest-mismatch";
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "replay-control-index-"));
	const index = path.join(scratch, "index");
	try {
		await repo.readTree(base, index);
		if (spec.restored) {
			const restore = await repo.diffText({
				base,
				head: spec.restored.commit,
				files: [...spec.restored.paths],
				binary: true,
			});
			await repo.applyPatch(restore, { cached: true, indexPath: index });
		}
		await repo.applyPatch(new TextDecoder().decode(patch), { cached: true, indexPath: index });
		return (await repo.writeTree(index)) === (await repo.resolveRef(`${commit}^{tree}`))
			? "verified"
			: "tree-mismatch";
	} catch {
		return "tree-mismatch";
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

/** The commit `dir`'s Git checkout is at, whether it holds a change, and the control its commit plants, checked. */
export async function replayTreeIdentity(dir: string): Promise<ReplayTreeIdentity> {
	const repo = vcs.git(dir);
	if (!repo) return { root: path.resolve(dir), commit: null, clean: false, control: null };
	const commit = (await repo.headSha()) ?? null;
	const details = commit ? await repo.commitDetails(commit) : null;
	const name = details && /^Replay-Control: (\S+)$/m.exec(details.message)?.[1];
	const patchSha256 = (details && /^Replay-Control-Patch: ([0-9a-f]{64})$/m.exec(details.message)?.[1]) ?? "";
	return {
		root: repo.info().repoRoot,
		commit,
		clean: !(await repo.isDirty()),
		control:
			commit && details && name
				? {
						name,
						patchSha256,
						base: details.parents[0] ?? null,
						patch: await controlPatchCheck(repo, commit, { name, patchSha256, parents: details.parents }),
					}
				: null,
	};
}

/** What a run records in every receipt: its control, its error-text switch and the trees of the fork and plugins it ran. */
export async function replayRunIdentity(input: {
	control: ReplayControlName | "";
	developmentSubset: number[] | null;
	legionRoot: string;
}): Promise<ReplayRunIdentity> {
	return {
		control: input.control,
		developmentSubset: input.developmentSubset,
		diagnose: replayDiagnose(),
		trees: {
			fork: await replayTreeIdentity(import.meta.dir),
			legion: await replayTreeIdentity(input.legionRoot),
		},
	};
}
