/**
 * `core.requested-model-role`, `core.sampling-overrides` and `core.compaction-count` against the scans the session
 * manager made before them: `lastModelChangeRole` over the branch, with and without `skipRouterMoves` and
 * `skipEphemeral`; the newest `sampling_change` in the file, on any branch; and the compactions on the branch. After
 * every step each is read from the whole session and from each compaction's record on the branch plus the entries from
 * its cut on.
 *
 * Each step names the wrong fold it catches: one that keeps router moves, or drops every `fallback` change, or takes a
 * flagged change of another role for a router move; a sampling fold over the branch alone (every `sampling_change`
 * lies off the branch), or one that passes over an empty snapshot; a count of every compaction in the file.
 */
import { describe, expect, it } from "bun:test";
import {
	compactionCountReducer,
	requestedModelRoleReducer,
	samplingOverridesReducer,
} from "@oh-my-pi/pi-coding-agent/session/open-facts";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	type ModelFallbackCause,
	PREWALK_MODEL_CHANGE_ROLE,
	TEMPORARY_MODEL_CHANGE_ROLE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { lastModelChangeRole, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { branchCompactionCount, newestSamplingOverrides, readFromRecord } from "./reducer-readers";

const ROLE_OPTIONS = [
	undefined,
	{ skipRouterMoves: true },
	{ skipEphemeral: true },
	{ skipEphemeral: true, skipRouterMoves: true },
] as const;

function fallbackFrom(from: string): ModelFallbackCause {
	return { from, trigger: "request-error", reason: "503 Service Unavailable" };
}

function user(s: SessionManager, text: string): string {
	return s.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

/** Each reader's answer over the whole session and from every record on the branch, against the scan it replaced. */
function expectScanAnswers(s: SessionManager, step: string): void {
	const branch = s.getBranch();
	const entries = s.getEntries();
	const requested = lastModelChangeRole(branch, { skipRouterMoves: true });
	const sampling = newestSamplingOverrides(entries);
	const compactions = branchCompactionCount(branch);
	for (const options of ROLE_OPTIONS) {
		expect(s.getLastModelChangeRole(options), `${step}: role ${JSON.stringify(options)}`).toBe(
			lastModelChangeRole(branch, options),
		);
	}
	expect(s.getSamplingOverrides(), `${step}: sampling`).toEqual(sampling);
	expect(s.getCompactionCount(), `${step}: compactions`).toBe(compactions);
	for (const entry of branch) {
		if (entry.type !== "compaction" || !entry.resume) continue;
		const from = `${step}: from the record of ${entry.summary}`;
		expect(readFromRecord(s, entry.id, requestedModelRoleReducer, undefined), `${from}: role`).toBe(requested);
		expect(readFromRecord(s, entry.id, samplingOverridesReducer, undefined), `${from}: sampling`).toEqual(sampling);
		expect(readFromRecord(s, entry.id, compactionCountReducer, undefined), `${from}: compactions`).toBe(compactions);
	}
}

describe("the requested role, sampling and compaction count reducers against the scans they replace", () => {
	it("give the scans' answers through router moves, session-local switches, sibling branches and compactions", () => {
		const s = SessionManager.inMemory();
		expectScanAnswers(s, "an empty session");

		s.appendModelChange("anthropic/claude-opus-5-5");
		const first = user(s, "first");
		expectScanAnswers(s, "the default model");

		s.appendSamplingChange({ temperature: 0.2 });
		// Every sampling snapshot lies off the branch: a fold over the branch alone answers undefined here.
		expectScanAnswers(s, "a sampling snapshot");

		s.appendModelChange("anthropic/claude-sonnet-4-5", "smol");
		s.appendModelChange("openai/sol", EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: fallbackFrom("anthropic/claude-sonnet-4-5"),
		});
		// The router's move: with `skipRouterMoves` the scan answers "smol"; a fold that keeps the move, "fallback".
		expectScanAnswers(s, "a router move after a role");

		s.appendModelChange("anthropic/claude-sonnet-4-5", EPHEMERAL_MODEL_CHANGE_ROLE, { fallbackReturn: true });
		expectScanAnswers(s, "the router's return");

		s.appendModelChange("anthropic/claude-haiku-4-5", TEMPORARY_MODEL_CHANGE_ROLE);
		s.appendModelChange("openai/mini", EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: fallbackFrom("anthropic/claude-haiku-4-5"),
		});
		expectScanAnswers(s, "a router move after a temporary switch");

		const firstKept = user(s, "kept by the first compaction");
		s.appendCompaction("one", undefined, firstKept, 100);
		expectScanAnswers(s, "the first compaction");

		s.appendModelChange("anthropic/claude-opus-5-5", PREWALK_MODEL_CHANGE_ROLE);
		s.appendModelChange("openai/mini", "smol", { fallback: fallbackFrom("anthropic/claude-opus-5-5") });
		// A flagged change of another role is no router move: the scan answers "smol"; a fold that skips every
		// flagged change answers "prewalk".
		expectScanAnswers(s, "a flagged change of another role after a prewalk handoff");

		s.appendModelChange("anthropic/claude-sonnet-4-5", EPHEMERAL_MODEL_CHANGE_ROLE);
		// An unflagged retry hop is no router move either: the scan answers "fallback"; a fold that skips every
		// `fallback` change answers "smol".
		expectScanAnswers(s, "an unflagged retry hop");

		s.appendSamplingChange({});
		// The empty snapshot clears the overrides: the scan answers `{}`, a fold that passes over it the old one.
		expectScanAnswers(s, "an empty sampling snapshot");

		const mainLeaf = s.getLeafId();
		if (!mainLeaf) throw new Error("Expected the main branch's leaf");
		s.branch(first);
		s.appendSamplingChange({ topP: 0.5 });
		s.appendModelChange("anthropic/claude-haiku-4-5", TEMPORARY_MODEL_CHANGE_ROLE);
		const sideKept = user(s, "kept on the side branch");
		s.appendCompaction("side", undefined, sideKept, 100);
		expectScanAnswers(s, "a side branch with its own sampling snapshot and compaction");

		s.branch(mainLeaf);
		// The side branch's snapshot is the newest in the file; its compaction is not on this branch, so a count of
		// every compaction in the file answers 2 where the scan answers 1.
		expectScanAnswers(s, "back on the main branch");

		const secondKept = user(s, "kept by the second compaction");
		s.appendCompaction("two", undefined, secondKept, 100);
		expectScanAnswers(s, "the second compaction, its record built on the first's");

		s.appendModelChange("openai/sol", EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: fallbackFrom("anthropic/claude-sonnet-4-5"),
		});
		s.appendSamplingChange({ temperature: 0.7, topK: 40 });
		expectScanAnswers(s, "a router move and a sampling snapshot after the second compaction");

		// The steps above reach every answer they name.
		expect(s.getLastModelChangeRole({ skipRouterMoves: true })).toBe("fallback");
		expect(s.getLastModelChangeRole()).toBe("fallback");
		expect(s.getLastModelChangeRole({ skipEphemeral: true })).toBe("smol");
		expect(s.getSamplingOverrides()).toEqual({ temperature: 0.7, topK: 40 });
		expect(s.getCompactionCount()).toBe(2);
	});
});
