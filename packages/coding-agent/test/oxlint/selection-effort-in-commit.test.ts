/**
 * omp/selection-effort-in-commit (scripts/oxlint/rules/selection-effort-in-commit.mjs): an effort chosen with a model
 * goes into that selection; no effort setter runs after a selection's await earlier in the same function (closed
 * blocks included) or in a promise callback of a selection. Real oxlint over
 * scripts/oxlint/fixtures/selection-effort-in-commit: the preset's try/catch escape, `/model`'s `.then` escape, the
 * tagged prewalk's withdrawal and the closed-block forms planted in `bad` are found at their lines; `good` (the effort
 * in the intent, set before the await, in a nested function, after an await that selects nothing, the documented blind
 * spots, another package) is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const RULE = "omp/selection-effort-in-commit";

describe("omp/selection-effort-in-commit", () => {
	it("finds each effort set after a selection's await or in a selection's promise callback", async () => {
		const findings = await lintFixture("selection-effort-in-commit", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// Escape (a): the preset's effort after the live switch's try/catch.
			`${RULE} packages/coding-agent/src/config/model-presets.ts:17`,
			// The tagged prewalk's withdrawal: its effort snapshot after the restore's selection.
			`${RULE} packages/coding-agent/src/session/agent-session.ts:27`,
			// After an await in a closed `if` block, a loop, an earlier `switch` case; in the call's own argument; through
			// `.call` after a selection in `as T`.
			`${RULE} packages/coding-agent/src/session/closed-block.ts:15`,
			`${RULE} packages/coding-agent/src/session/closed-block.ts:20`,
			`${RULE} packages/coding-agent/src/session/closed-block.ts:30`,
			`${RULE} packages/coding-agent/src/session/closed-block.ts:37`,
			`${RULE} packages/coding-agent/src/session/closed-block.ts:43`,
			// `/model`'s `.then` escape; `.catch`, `.finally`, a `.finally` down a chain; after awaiting a chain.
			`${RULE} packages/coding-agent/src/slash-commands/builtin-modes.ts:13`,
			`${RULE} packages/coding-agent/src/slash-commands/builtin-modes.ts:19`,
			`${RULE} packages/coding-agent/src/slash-commands/builtin-modes.ts:20`,
			`${RULE} packages/coding-agent/src/slash-commands/builtin-modes.ts:25`,
			`${RULE} packages/coding-agent/src/slash-commands/builtin-modes.ts:32`,
		]);
	});

	it("passes efforts that are part of the selection or no part of one, and the documented blind spots", async () => {
		expect(await lintFixture("selection-effort-in-commit", "good")).toEqual([]);
	});
});
