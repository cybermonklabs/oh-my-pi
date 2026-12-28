/**
 * omp/sql-store-error (scripts/oxlint/rules/sql-store-error.mjs): an error authored with a `SqlSessionStorage:`
 * message is a StoreError, so `storeErrorFields` keeps its message. Real oxlint over
 * scripts/oxlint/fixtures/sql-store-error: each planted author in `bad` is found at its line, and `good` is clean:
 * its store errors are the StoreError of the store module (declared at its top level, or imported from it)
 * directly, through two levels of subclass, through an alias or through a condition either way, its warnings are no
 * errors, the constructors it calls that build no error (`RegExp`, `URL`) are out of the rule, and its messages
 * that do not build the prefix (a `String.raw` template whose `\x3a` is no colon, another prefix spelled over a
 * concatenation) are not the store's.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const STORE = "packages/coding-agent/src/session/sql-session-storage.ts";
const OTHER = "packages/coding-agent/src/session/other-store-error.ts";
const USER = "packages/coding-agent/src/session/store-user.ts";

describe("omp/sql-store-error", () => {
	it("finds each store message authored by an error that is no StoreError", async () => {
		const findings = await lintFixture("sql-store-error", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// A StoreError declared at the top level of another file than the store module.
			`omp/sql-store-error ${OTHER}:5`,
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
			// AggregateError, whose message is its second argument, through an alias with and without `new`;
			// SuppressedError, whose message is its third; a subclass of AggregateError with no constructor of its own.
			`omp/sql-store-error ${STORE}:38`,
			`omp/sql-store-error ${STORE}:39`,
			`omp/sql-store-error ${STORE}:40`,
			`omp/sql-store-error ${STORE}:41`,
			// Error without `new` through an alias of an alias, a binding destructured off globalThis, and a `let`
			// assigned it after its declaration.
			`omp/sql-store-error ${STORE}:42`,
			`omp/sql-store-error ${STORE}:43`,
			`omp/sql-store-error ${STORE}:44`,
			// Error through `.call`, `.apply`, `.bind(...)(...)` and a comma expression; a message in a tagged template.
			`omp/sql-store-error ${STORE}:45`,
			`omp/sql-store-error ${STORE}:46`,
			`omp/sql-store-error ${STORE}:47`,
			`omp/sql-store-error ${STORE}:48`,
			`omp/sql-store-error ${STORE}:49`,
			// `super([], message)` in a subclass of AggregateError.
			`omp/sql-store-error ${STORE}:64`,
			// A class of its own inside a function, also called StoreError; a global of that name.
			`omp/sql-store-error ${STORE}:76`,
			`omp/sql-store-error ${STORE}:81`,
			// Error without `new` chosen by a condition in place and through a const, by `??`, `||` and `&&`; `new` of a
			// condition that can be StoreError or Error.
			`omp/sql-store-error ${STORE}:84`,
			`omp/sql-store-error ${STORE}:85`,
			`omp/sql-store-error ${STORE}:86`,
			`omp/sql-store-error ${STORE}:87`,
			`omp/sql-store-error ${STORE}:88`,
			`omp/sql-store-error ${STORE}:89`,
			// The prefix split over a concatenation of two strings, and of a string and a template.
			`omp/sql-store-error ${STORE}:90`,
			`omp/sql-store-error ${STORE}:91`,
			// StoreError imported from a module that is not the store's.
			`omp/sql-store-error ${USER}:5`,
		]);
	});

	it("passes store errors that are StoreErrors, warnings, and constructors that build no error", async () => {
		expect(await lintFixture("sql-store-error", "good")).toEqual([]);
	});
});
