/**
 * What a session answers for its model role, its sampling overrides, its compactions, its mode notes, the records of a
 * change its prompt withholds and the other records its readers take, over compactions, `/clear` and other branches.
 */
import { describe, expect, it } from "bun:test";
import { recordedMemorySnapshot } from "@oh-my-pi/pi-coding-agent/memories";
import { findPersistedRecall, persistRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { branchCarriesModeNote, hasEvalActivity } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { reasoningBoundaries } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import {
	GOAL_MODE_CONTEXT_MESSAGE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { branchModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	type ModelFallbackCause,
	PREWALK_MODEL_CHANGE_ROLE,
	TEMPORARY_MODEL_CHANGE_ROLE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { lastModelChangeRole, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { branchPromptRecords, missingHoldRecords, recordedHold } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { journaledPromptDigests, storedPromptOfEntry } from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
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
const MEMORY_ROOT = "/memory";
const RECALL_SCOPE = "scope";

function storePrompt(s: SessionManager, digest: string, text: string): void {
	s.appendCustomEntry("system-prompt", {
		digest,
		blocks: [`${text} ${BODY}`],
		toolNames: [],
		toolCommandNames: [],
		skills: [],
		operatorDigest: "operator",
	});
}

/** One record of each kind that {@link recordedAnswers} reads, with `of` in its values. */
function writeRecords(s: SessionManager, of: string, mentionedAgent: string): void {
	s.appendTtsrInjection([`${of} rule`]);
	s.appendCustomEntry("memory-snapshot", { root: MEMORY_ROOT, summary: `${of} summary`, learned: `${of} lesson` });
	persistRecall(s, RECALL_SCOPE, { text: `${of} recall`, memories: [] });
	storePrompt(s, `${of} prompt`, of);
	s.appendCustomEntry("system-prompt-digest", `${of} prompt`);
	s.appendCustomEntry("system-prompt", { modelKey: "model", reasoningBoundary: { through: 1, epoch: of } });
	s.appendCustomEntry("tool-definitions", [{ name: "read", description: `${of} read`, parameters: {} }]);
	s.appendCustomEntry("tool-definitions-digest", `${of} tools`);
	s.appendCustomEntry("model_mention", { agent: mentionedAgent, selector: `anthropic/${of}`, name: of });
}

function recordedAnswers(s: SessionManager) {
	const { promptDigest, toolsDigest, stored, tools } = branchPromptRecords(s);
	return {
		rules: s.getInjectedTtsrRules(),
		memory: recordedMemorySnapshot(s, MEMORY_ROOT),
		recall: findPersistedRecall(s, RECALL_SCOPE)?.text,
		promptDigest,
		toolsDigest,
		storedPrompts: [...stored.keys()],
		tools: [...tools.values()].map(tool => tool.description),
		mentions: branchModelMentions(s).map(mention => mention.name),
		evalActivity: hasEvalActivity(s),
		journaledPrompts: [...journaledPromptDigests(s)],
		withheldSince: recordedHold(s, "own prompt")?.since,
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

	// If this regresses, a resumed session sends its plan or goal note again after each compaction, or never again
	// after `/clear`.
	it("carries a mode note over a compaction and none from before `/clear`", () => {
		const s = SessionManager.inMemory();
		const carried = () =>
			[PLAN_MODE_CONTEXT_MESSAGE_TYPE, GOAL_MODE_CONTEXT_MESSAGE_TYPE].map(kind =>
				branchCarriesModeNote(s.getBranchView(), kind),
			);
		s.appendCustomMessageEntry(PLAN_MODE_CONTEXT_MESSAGE_TYPE, "plan", false);
		s.appendCustomMessageEntry(GOAL_MODE_CONTEXT_MESSAGE_TYPE, "goal", false);
		s.appendCompaction("one", undefined, user(s, "kept"), 100);
		expect(carried()).toEqual([true, true]);

		s.appendResetBoundary();
		expect(carried()).toEqual([false, false]);
		s.appendCustomMessageEntry(GOAL_MODE_CONTEXT_MESSAGE_TYPE, "new goal", false);
		s.appendCompaction("two", undefined, user(s, "next"), 100);
		expect(carried()).toEqual([false, true]);
	});

	// If this regresses, each reply under a withheld prompt change records the change again, or a resumed process misses
	// a setting that only another branch recorded.
	it("lacks only the hold records it does not carry itself, whatever the hold is named", () => {
		const s = SessionManager.inMemory();
		const hold = { digest: "p", hold: "__proto__" };
		const missing = () =>
			missingHoldRecords(s.getBranchView(), { ...hold, since: 10, toldInFull: false, settings: ["a", "side"] });
		s.appendCustomEntry("system-prompt-hold", { digest: "p", since: 10 });
		const fork = s.appendCustomEntry("system-prompt-held-settings", { ...hold, settings: [{ id: "a" }] });
		s.appendCustomEntry("system-prompt-held-settings", { ...hold, settings: [{ id: "side" }] });
		s.branch(fork);
		s.appendCompaction("one", undefined, user(s, "kept"), 100);
		expect(missing()).toEqual({ dated: true, unnamed: new Set(["side"]) });

		s.appendCustomEntry("system-prompt-hold-end", { digest: "p" });
		expect(missing()).toEqual({ dated: false, unnamed: new Set(["a", "side"]) });
	});

	// If this regresses, a resumed session follows the rules, the memory, the prompt or the tools of a branch it left,
	// or parses an old prompt again for each question about it.
	it("takes its own branch's records once resumed, and only the whole file's from every branch", async () => {
		using dir = TempDir.createSync("@omp-branch-readers-");
		const written = SessionManager.create(dir.path(), dir.path(), undefined, { suppressBreadcrumb: true });
		const first = user(written, "first");
		storePrompt(written, "own prompt", "replaced");
		writeRecords(written, "own", "m1");
		const own = written.getLeafId();
		if (!own) throw new Error("Expected the own branch's leaf");
		// The branch that is left lies later in the file, so a reader of the whole file finds its records first.
		written.branch(first);
		writeRecords(written, "left", "m2");
		written.appendCustomEntry("system-prompt-hold", { digest: "own prompt", since: 10 });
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
			const readBack = () => resumed.coldStoreStats().materializations - before;
			const answers = {
				rules: ["own rule"],
				memory: { summary: "own summary", learned: "own lesson" },
				recall: "own recall",
				promptDigest: "own prompt",
				toolsDigest: "own tools",
				storedPrompts: ["own prompt"],
				tools: ["own read"],
				mentions: ["own"],
				evalActivity: false,
				journaledPrompts: ["own prompt", "left prompt"],
				withheldSince: 10,
			};
			expect(recordedAnswers(resumed)).toEqual(answers);
			expect(readBack()).toBe(0);

			const stored = branchPromptRecords(resumed).stored.get("own prompt");
			expect(stored && storedPromptOfEntry(stored.entry)?.blocks).toEqual([`own ${BODY}`]);
			expect(readBack()).toBe(1);
			expect([...reasoningBoundaries(resumed)]).toEqual([["model", { through: 1, epoch: "own" }]]);

			resumed.appendResetBoundary();
			expect(recordedAnswers(resumed)).toEqual({ ...answers, recall: undefined });
			expect([...reasoningBoundaries(resumed)]).toEqual([]);
		} finally {
			await resumed.close();
		}
	});

	// If this regresses, a session goes on with the prompt or the reasoning boundary an edit replaced.
	it("reads its prompt records again once one was edited in place", () => {
		const s = SessionManager.inMemory();
		const digest = s.appendCustomEntry("system-prompt-digest", "before");
		const prompt = s.appendCustomEntry("system-prompt", {
			modelKey: "model",
			reasoningBoundary: { through: 1, epoch: "before" },
		});
		const answers = () => ({
			promptDigest: branchPromptRecords(s).promptDigest,
			boundaries: [...reasoningBoundaries(s)],
		});
		expect(answers()).toEqual({ promptDigest: "before", boundaries: [["model", { through: 1, epoch: "before" }]] });

		s.updateEntryBody(digest, entry => {
			if (entry.type === "custom") entry.data = "after";
		});
		s.updateEntryBody(prompt, entry => {
			if (entry.type === "custom")
				entry.data = { modelKey: "model", reasoningBoundary: { through: 2, epoch: "after" } };
		});
		expect(answers()).toEqual({ promptDigest: "after", boundaries: [["model", { through: 2, epoch: "after" }]] });
	});

	// If this regresses, one failed read of a record leaves a model without its reasoning boundary until the next edit,
	// and its requests replay the reasoning a replaced prompt ended.
	it("reads the reasoning boundaries again after a read of them failed", () => {
		const s = SessionManager.inMemory();
		const record = s.getEntry(s.appendCustomEntry("system-prompt"));
		if (record?.type !== "custom") throw new Error("Expected the prompt's record");
		let failing = true;
		Object.defineProperty(record, "data", {
			configurable: true,
			get: () => {
				if (failing) throw new Error("the record cannot be read");
				return { modelKey: "model", reasoningBoundary: { through: 1, epoch: "own" } };
			},
		});
		expect(() => reasoningBoundaries(s)).toThrow("the record cannot be read");

		failing = false;
		expect([...reasoningBoundaries(s)]).toEqual([["model", { through: 1, epoch: "own" }]]);
	});
});
