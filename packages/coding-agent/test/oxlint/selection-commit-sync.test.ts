/**
 * omp/selection-commit-sync (scripts/oxlint/rules/selection-commit-sync.mjs): the selection commit
 * (src/session/selection/commit.ts) is one synchronous step, and the writers it is handed do not leave it. Real oxlint
 * over scripts/oxlint/fixtures/selection-commit-sync: each await, async function, promise callback, scheduler and
 * writer escape planted in `bad` is found at its line; `good` (writers called, their results returned and stored, a
 * writer handed to a helper) and `outside` (preparation, which may await and return its writers) are clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const RULE = "omp/selection-commit-sync";
const COMMIT = "packages/coding-agent/src/session/selection/commit.ts";
const at = (...lines: number[]) => lines.map(line => `${RULE} ${COMMIT}:${line}`);

describe("omp/selection-commit-sync", () => {
	it("finds each way the commit yields, schedules work past its step, or lets a writer go", async () => {
		const findings = await lintFixture("selection-commit-sync", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// `.then`, `.catch`, `["finally"]`.
			...at(20, 21, 22),
			// queueMicrotask, setTimeout, setInterval, setImmediate, process.nextTick, globalThis.setTimeout, new Promise.
			...at(23, 24, 25, 26, 27, 28, 29),
			// A writer stored in a member, stored in a variable outside the function, and returned.
			...at(30, 31, 32),
			// An async method, its await, and a `for await`.
			...at(35, 36, 37),
			// A destructured parameter returned; an alias returned by an arrow; a `let` assigned a writer, returned; a
			// destructured binding returned in an object literal.
			...at(42, 50, 51, 52),
			// A writer through a conditional and an array, and through a comma expression and `??`.
			...at(56, 57),
			// A variable typed SelectionWriters, and a parameter typed `selection.SelectionWriters`, returned.
			...at(62, 63),
			// A constructor parameter property holding a writer, and an async arrow.
			...at(67, 70),
		]);
	});

	it("passes a commit that calls its writers and returns or stores only what they give back", async () => {
		expect(await lintFixture("selection-commit-sync", "good")).toEqual([]);
	});

	it("reads only the commit file: preparation beside it may await and return its writers", async () => {
		expect(await lintFixture("selection-commit-sync", "outside")).toEqual([]);
	});
});
