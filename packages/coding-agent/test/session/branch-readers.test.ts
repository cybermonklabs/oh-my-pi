/**
 * What a session answers for its model role, its sampling overrides, its compactions and the other records its readers
 * take, over compactions, `/clear` and other branches.
 */
import { describe, expect, it } from "bun:test";
import { findPersistedRecall, persistRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { hasEvalActivity } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	type ModelFallbackCause,
	PREWALK_MODEL_CHANGE_ROLE,
	TEMPORARY_MODEL_CHANGE_ROLE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { lastModelChangeRole, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { latestTodoPhases } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";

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

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);
const RECALL_SCOPE = "scope";

/** One record of each kind that {@link recordedAnswers} reads, with `of` in its values. */
function writeRecords(s: SessionManager, of: string): void {
	s.appendTtsrInjection([`${of} rule`]);
	persistRecall(s, RECALL_SCOPE, { text: `${of} recall`, memories: [] });
	s.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
		phases: [{ name: `${of} list`, tasks: [{ content: BODY, status: "pending" }] }],
	});
}

function recordedAnswers(s: SessionManager) {
	return {
		rules: s.getInjectedTtsrRules(),
		recall: findPersistedRecall(s, RECALL_SCOPE)?.text,
		todo: latestTodoPhases(s).map(phase => phase.name),
		evalActivity: hasEvalActivity(s),
	};
}

/** Each getter's answer against a scan: of the branch, and for the sampling overrides of the whole file. */
function expectScanAnswers(s: SessionManager, step: string): void {
	const branch = s.getBranch();
	for (const options of ROLE_OPTIONS) {
		expect(s.getLastModelChangeRole(options), `${step}: role ${JSON.stringify(options)}`).toBe(
			lastModelChangeRole(branch, options),
		);
	}
	const newest = s.getEntries().findLast(entry => entry.type === "sampling_change");
	const sampling = newest?.type === "sampling_change" ? newest.sampling : undefined;
	expect(s.getSamplingOverrides(), `${step}: sampling`).toEqual(sampling);
	const compactions = branch.filter(entry => entry.type === "compaction").length;
	expect(s.getCompactionCount(), `${step}: compactions`).toBe(compactions);
}

describe("a session's branch", () => {
	it("gives the role, sampling overrides and compaction count over router moves, other branches and compactions", () => {
		const s = SessionManager.inMemory();
		expectScanAnswers(s, "an empty session");

		s.appendModelChange("anthropic/claude-opus-5-5");
		const first = user(s, "first");
		expectScanAnswers(s, "the default model");

		s.appendSamplingChange({ temperature: 0.2 });
		// Every sampling snapshot lies off the branch: a reader of the branch alone answers undefined here.
		expectScanAnswers(s, "a sampling snapshot");

		s.appendModelChange("anthropic/claude-sonnet-4-5", "smol");
		s.appendModelChange("openai/sol", EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: fallbackFrom("anthropic/claude-sonnet-4-5"),
		});
		expectScanAnswers(s, "a router move after a role");
		expect(s.getLastModelChangeRole({ skipRouterMoves: true })).toBe("smol");

		s.appendModelChange("anthropic/claude-sonnet-4-5", EPHEMERAL_MODEL_CHANGE_ROLE, { fallbackReturn: true });
		expectScanAnswers(s, "the router's return");

		s.appendModelChange("anthropic/claude-haiku-4-5", TEMPORARY_MODEL_CHANGE_ROLE);
		s.appendModelChange("openai/mini", EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: fallbackFrom("anthropic/claude-haiku-4-5"),
		});
		expectScanAnswers(s, "a router move after a temporary switch");

		s.appendCompaction("one", undefined, user(s, "kept by the first compaction"), 100);
		expectScanAnswers(s, "the first compaction");

		s.appendModelChange("anthropic/claude-opus-5-5", PREWALK_MODEL_CHANGE_ROLE);
		s.appendModelChange("openai/mini", "smol", { fallback: fallbackFrom("anthropic/claude-opus-5-5") });
		// A flagged change of another role is no router move.
		expectScanAnswers(s, "a flagged change of another role after a prewalk handoff");
		expect(s.getLastModelChangeRole({ skipRouterMoves: true })).toBe("smol");

		s.appendModelChange("anthropic/claude-sonnet-4-5", EPHEMERAL_MODEL_CHANGE_ROLE);
		// Nor is an unflagged retry hop.
		expectScanAnswers(s, "an unflagged retry hop");
		expect(s.getLastModelChangeRole({ skipRouterMoves: true })).toBe("fallback");

		s.appendSamplingChange({});
		// The empty snapshot clears the overrides.
		expectScanAnswers(s, "an empty sampling snapshot");
		expect(s.getSamplingOverrides()).toEqual({});

		const mainLeaf = s.getLeafId();
		if (!mainLeaf) throw new Error("Expected the main branch's leaf");
		s.branch(first);
		s.appendSamplingChange({ topP: 0.5 });
		s.appendModelChange("anthropic/claude-haiku-4-5", TEMPORARY_MODEL_CHANGE_ROLE);
		s.appendCompaction("side", undefined, user(s, "kept on the side branch"), 100);
		expectScanAnswers(s, "a side branch with its own sampling snapshot and compaction");

		s.branch(mainLeaf);
		// The side branch's snapshot is the newest in the file; its compaction is not on this branch.
		expectScanAnswers(s, "back on the main branch");
		expect(s.getSamplingOverrides()).toEqual({ topP: 0.5 });
		expect(s.getCompactionCount()).toBe(1);

		s.appendCompaction("two", undefined, user(s, "kept by the second compaction"), 100);
		s.appendModelChange("openai/sol", EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: fallbackFrom("anthropic/claude-sonnet-4-5"),
		});
		s.appendSamplingChange({ temperature: 0.7, topK: 40 });
		expectScanAnswers(s, "a router move and a sampling snapshot after the second compaction");
		expect(s.getLastModelChangeRole()).toBe("fallback");
		expect(s.getLastModelChangeRole({ skipRouterMoves: true })).toBe("fallback");
		expect(s.getLastModelChangeRole({ skipEphemeral: true })).toBe("smol");
		expect(s.getSamplingOverrides()).toEqual({ temperature: 0.7, topK: 40 });
		expect(s.getCompactionCount()).toBe(2);
	});

	// If this regresses, a resumed session follows the rules, the memory or the to-do list of a branch it left, or reads
	// its old entries back for each question about them.
	it("takes its own branch's records once resumed, without reading an old entry back", async () => {
		using dir = TempDir.createSync("@omp-branch-readers-");
		const written = SessionManager.create(dir.path(), dir.path(), undefined, { suppressBreadcrumb: true });
		const first = user(written, `first ${BODY}`);
		writeRecords(written, "own");
		const own = written.getLeafId();
		if (!own) throw new Error("Expected the own branch's leaf");
		// The branch that is left lies later in the file, so a reader of the whole file finds its records first.
		written.branch(first);
		writeRecords(written, "left");
		written.appendMessage({
			role: "toolResult",
			toolCallId: "call-eval",
			toolName: "eval",
			content: [{ type: "text", text: "2" }],
			isError: false,
			timestamp: 1,
		});
		written.branch(own);
		written.appendCompaction("summary", undefined, user(written, "kept"), 100);
		await written.ensureOnDisk();
		await written.close();

		const resumed = await SessionManager.open(written.getSessionFile()!, undefined, undefined, {
			suppressBreadcrumb: true,
		});
		try {
			expect(resumed.coldStoreStats().coldEntries).toBeGreaterThan(0);
			const before = resumed.coldStoreStats().materializations;
			const answers = { rules: ["own rule"], recall: "own recall", todo: ["own list"], evalActivity: false };
			expect(recordedAnswers(resumed)).toEqual(answers);
			resumed.appendResetBoundary();
			expect(recordedAnswers(resumed)).toEqual({ ...answers, recall: undefined });
			expect(resumed.coldStoreStats().materializations - before).toBe(0);
		} finally {
			await resumed.close();
		}
	});
});
