/**
 * omp/session-manager-census (scripts/oxlint/rules/session-manager-census.mjs): in packages/coding-agent/src outside
 * session-manager.ts, each reference to the full `SessionManager` (in a type, as a static, as a value), each use of a
 * name of PRODUCERS, and each alias that takes a value named as a session manager under a name the name-only writer
 * checks do not read, are counted per file and member, and the counts must equal CENSUS. Imports that hand the class
 * on under another name (a barrel, a rename, a namespace import, a dynamic `import()`, an `import()` type with no name
 * after it) and re-exports that REEXPORTS does not list are reported. Real oxlint over
 * scripts/oxlint/fixtures/session-manager-census: each planted holder, alias and form in `bad` is found at its line,
 * with a count above and below CENSUS and a listed re-export gone; `good`, with listed members at their counts, a view
 * holder, the forms that keep a session manager's name or annotate the view, and the listed re-export, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture, lintFixtureAsTsPrivate } from "./oxlint";

const PLANTED = "packages/coding-agent/src/modes/controllers/planted.ts";
const ALIASES = "packages/coding-agent/src/modes/controllers/probe-alias.ts";

describe("omp/session-manager-census", () => {
	it("finds each unlisted holder or producer call, each form that hides one, and each count gone wrong", async () => {
		const findings = await lintFixture("session-manager-census", "bad");

		// Each finding's place, and the words in its message that name what broke there.
		const expected: Array<[string, string]> = [
			// One static call more than CENSUS counts, and a counted call that is gone.
			[
				"packages/coding-agent/src/cli/models-cli.ts:6",
				"`SessionManager.inMemory` in runModelsListing is a reference beyond the 1 CENSUS counts there",
			],
			[
				"packages/coding-agent/src/commands/complete.ts:1",
				"CENSUS counts 1 `SessionManager.list` in completeSessions, which holds 0",
			],
			// The public entry no longer re-exports the module that REEXPORTS lists.
			["packages/coding-agent/src/index.ts:1", "REEXPORTS lists `*` in this file, which no longer re-exports it"],
			// Imports that hand the class on under another name: a barrel, a rename, a namespace.
			[`${PLANTED}:2`, "`SessionManager` is imported from `../../index`, not from session-manager"],
			[`${PLANTED}:3`, "`SessionManager` is imported or exported as `Journal`"],
			[`${PLANTED}:4`, "A namespace import of session-manager"],
			// Re-exports that REEXPORTS does not list, one of them renamed.
			[`${PLANTED}:8`, "`SessionManager` is re-exported here"],
			[`${PLANTED}:9`, "`placeSession` is imported or exported as `place`"],
			[`${PLANTED}:9`, "`placeSession` is re-exported here"],
			// Unlisted holders and producer calls: a type and a static call, a static taken, a destructured static, a
			// producer passed as a value, a producer constructed, a dynamic import and a producer called.
			[`${PLANTED}:14`, "`SessionManager.open` in plantedHolders: a holder of the full session manager"],
			[`${PLANTED}:14`, "`SessionManager` in plantedHolders: a holder of the full session manager"],
			[`${PLANTED}:15`, "`SessionManager.open` in plantedHolders: a holder of the full session manager"],
			[`${PLANTED}:16`, "`SessionManager (value)` in plantedHolders: a holder of the full session manager"],
			[`${PLANTED}:17`, "`placeSession` in plantedHolders: a holder of the full session manager"],
			[`${PLANTED}:18`, "`ClaudeSessionStore` in plantedHolders: a holder of the full session manager"],
			[`${PLANTED}:19`, "A dynamic `import()` of session-manager"],
			[`${PLANTED}:20`, "`createSessionManager` in plantedHolders: a holder of the full session manager"],
			// An `import()` type of the module with no name after it, and one with the class's name.
			[`${PLANTED}:23`, "A namespace import of session-manager"],
			[`${PLANTED}:25`, "`SessionManager` in Held: a holder of the full session manager"],
			// Aliases of a session manager under another name: off a carrier's property, through a destructured
			// parameter, of sdk.ts's `fullSessionManager`, by an assignment, a destructured default and a fallback.
			[`${ALIASES}:5`, "`journal` in probeAliasHolder takes the session manager named `sessionManager`"],
			[`${ALIASES}:10`, "`journal` in probeDestructuredHolder takes the session manager named `sessionManager`"],
			[`${ALIASES}:16`, "`probeJournal` in probeScopeAlias takes the session manager named `fullSessionManager`"],
			[`${ALIASES}:19`, "`later` in probeScopeAlias takes the session manager named `fullSessionManager`"],
			[`${ALIASES}:20`, "`held` in probeScopeAlias takes the session manager named `sessionManager`"],
			[`${ALIASES}:21`, "`either` in probeScopeAlias takes the session manager named `fullSessionManager`"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/session-manager-census ${at}`),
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

	it("passes the listed members at their counts, holders of the view and the listed re-export", async () => {
		expect(await lintFixture("session-manager-census", "good")).toEqual([]);
	});

	it("keys AgentSession's listed members alike written `#name` or TypeScript's `private name`", async () => {
		const { findings, rewritten } = await lintFixtureAsTsPrivate("session-manager-census", "good");
		expect({ rewritten, findings }).toEqual({ rewritten: 2, findings: [] });
	});
});
