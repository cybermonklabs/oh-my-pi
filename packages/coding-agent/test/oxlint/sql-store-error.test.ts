/**
 * omp/sql-store-error (scripts/oxlint/rules/sql-store-error.mjs): an error authored with a `SqlSessionStorage:`
 * message is a StoreError, so `storeErrorFields` keeps its message. Real oxlint over
 * scripts/oxlint/fixtures/sql-store-error: each planted author in `bad` is found at its line, and `good`, whose
 * store errors are StoreErrors directly or through two levels of subclass and whose warnings are no errors, is
 * clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const STORE = "packages/coding-agent/src/session/sql-session-storage.ts";

describe("omp/sql-store-error", () => {
	it("finds each store message authored by an error that is no StoreError", async () => {
		const findings = await lintFixture("sql-store-error", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// `super(...)` in a subclass of Error, and in a subclass two steps from it.
			`omp/sql-store-error ${STORE}:8`,
			`omp/sql-store-error ${STORE}:16`,
			// A bare Error: double-quoted, single-quoted, a TypeError's template, a concatenation; an AggregateError.
			`omp/sql-store-error ${STORE}:26`,
			`omp/sql-store-error ${STORE}:27`,
			`omp/sql-store-error ${STORE}:28`,
			`omp/sql-store-error ${STORE}:29`,
			`omp/sql-store-error ${STORE}:30`,
			// Error read off globalThis, with and without `new`; Error called without `new`; an alias of Error, with
			// and without `new` (the alias's declaration is no finding).
			`omp/sql-store-error ${STORE}:33`,
			`omp/sql-store-error ${STORE}:34`,
			`omp/sql-store-error ${STORE}:35`,
			`omp/sql-store-error ${STORE}:36`,
			`omp/sql-store-error ${STORE}:37`,
		]);
	});

	it("passes store errors that are StoreErrors directly or through subclasses, and warnings", async () => {
		expect(await lintFixture("sql-store-error", "good")).toEqual([]);
	});
});
