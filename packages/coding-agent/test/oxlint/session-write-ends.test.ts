/**
 * omp/session-write-ends (scripts/oxlint/rules/session-write-ends.mjs): in packages/coding-agent/src outside
 * session-manager.ts, each `releaseRetainedEntries` on any receiver, and each `seal` on a receiver that holds the full
 * session manager (declared with its type, a writer field, a session manager's name), is in a member ENDS lists, at
 * its count. Real oxlint over scripts/oxlint/fixtures/session-write-ends: in `bad`, the release planted in main.ts's
 * `claimOpenedSession` (the manager a live session is claimed for), seals on a typed name and a session manager's
 * name and a release taken are found at their lines, with a count above and below ENDS; a `seal` of another class's
 * object is not. `good`, with each listed member at its count (disposal through `#journal`, the unpack's and the
 * failed resume's releases, the /tan clone's seal), a component's `seal` and session-manager.ts's own, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const MAIN = "packages/coding-agent/src/main.ts";
const TRANSFER = "packages/coding-agent/src/session/session-transfer.ts";

describe("omp/session-write-ends", () => {
	it("finds each unlisted ending of a full session manager's writes, and each count gone wrong", async () => {
		const findings = await lintFixture("session-write-ends", "bad");
		const expected: Array<[string, string]> = [
			[`${MAIN}:5`, "`releaseRetainedEntries` in claimOpenedSession ends a full session manager's writes"],
			[`${MAIN}:11`, "`seal` in endings ends a full session manager's writes"],
			[`${MAIN}:12`, "`seal` in endings ends a full session manager's writes"],
			[`${MAIN}:13`, "`releaseRetainedEntries` in endings ends a full session manager's writes"],
			[`${TRANSFER}:1`, "ENDS counts 1 `releaseRetainedEntries` in placeSession, which holds 0"],
			[`${TRANSFER}:6`, "`releaseRetainedEntries` in forkIfMovedAway is an ending beyond the 1 ENDS counts there"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/session-write-ends ${at}`),
		);
		const left = findings.map(({ file, line, message }) => ({ at: `${file}:${line}`, message }));
		const missing = expected.filter(([at, words]) => {
			const index = left.findIndex(finding => finding.at === at && finding.message.includes(words));
			if (index >= 0) left.splice(index, 1);
			return index < 0;
		});
		expect(missing).toEqual([]);
		expect(left).toEqual([]);
	});

	it("passes the listed endings at their counts, a component's seal and the manager's own file", async () => {
		expect(await lintFixture("session-write-ends", "good")).toEqual([]);
	});
});
