/**
 * omp/writer-type-casts (scripts/oxlint/rules/writer-type-casts.mjs): no type assertion in packages/coding-agent/src
 * outside session-manager.ts gives an expression a type that holds a writer the views leave out, unless LISTED_CASTS
 * counts it in its member. The rule reads the target type's syntax: a full type, a carrier of one (FULL_CARRIERS), a
 * method named for a writer, a same-file type that holds one, an indexed access by a full property or a writer, and a
 * type query through a full property. Real oxlint over scripts/oxlint/fixtures/writer-type-casts: each planted cast in
 * `bad` is found at its line, with a listed member's cast beyond its count and a listed member with none; `good`,
 * with casts to views, to keys, to properties that are no writers and the listed casts, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const PLANTED = "packages/coding-agent/src/modes/controllers/planted-casts.ts";
const READ = "packages/coding-agent/src/tools/read.ts";

describe("omp/writer-type-casts", () => {
	it("finds each cast to a type that holds a writer, and each listed count gone wrong", async () => {
		const findings = await lintFixture("writer-type-casts", "bad");

		// Each finding's place, and the words in its message that name what broke there.
		const expected: Array<[string, string]> = [
			// To the full type, as `as` and as `<T>x`; to a type literal with a writer method.
			[`${PLANTED}:25`, "holds a writer (`SessionManager`)"],
			[`${PLANTED}:26`, "holds a writer (a method `branch`)"],
			[`${PLANTED}:27`, "holds a writer (`SessionManager`)"],
			// To a same-file interface with `send`, one that extends it, and an alias with `branch`.
			[`${PLANTED}:28`, "holds a writer (`Courier`: a method `send`)"],
			[`${PLANTED}:29`, "holds a writer (`Relay`: `Courier`: a method `send`)"],
			[`${PLANTED}:30`, "holds a writer (`Mover`: a method `branch`)"],
			// To a carrier; an indexed access by a full property and by a writer of a full type; a type query.
			[`${PLANTED}:31`, "holds a writer (`AgentSessionConfig`, which holds a full type)"],
			[`${PLANTED}:32`, 'holds a writer (`["sessionManager"]`)'],
			[`${PLANTED}:33`, 'holds a writer (`["branch"]` of `SessionManager`)'],
			[`${PLANTED}:34`, "holds a writer (`typeof` through `sessionManager`)"],
			// The full bus as a type argument, the full type as an `import()` type, and a job ending as a property
			// with a function type.
			[`${PLANTED}:35`, "holds a writer (`IrcBus`)"],
			[`${PLANTED}:36`, "holds a writer (`SessionManager`)"],
			[`${PLANTED}:37`, "holds a writer (a method `cancelAll`)"],
			// A listed member with no cast left, and a listed member with one cast more than it counts.
			[`${READ}:1`, "LISTED_CASTS counts 1 cast(s) in ReadTool.#executeSpeculativeRead, which holds 0"],
			[`${READ}:11`, "in appendRepeatReadHint, beyond the 1 LISTED_CASTS counts there"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/writer-type-casts ${at}`),
		);
		// Two findings may share a line, so each expected one takes the first finding there whose message holds its words.
		const left = findings.map(({ file, line, message }) => ({ at: `${file}:${line}`, message }));
		const missing = expected.filter(([at, words]) => {
			const index = left.findIndex(finding => finding.at === at && finding.message.includes(words));
			if (index >= 0) left.splice(index, 1);
			return index < 0;
		});
		expect(missing).toEqual([]);
		expect(left).toEqual([]);
	});

	it("passes casts to views and to types that hold no writer, and the listed casts", async () => {
		expect(await lintFixture("writer-type-casts", "good")).toEqual([]);
	});
});
