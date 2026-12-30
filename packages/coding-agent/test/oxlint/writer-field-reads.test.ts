/**
 * omp/writer-field-reads (scripts/oxlint/rules/writer-field-reads.mjs): the private fields that hold a full type beside
 * a view of the same object (AgentSession's `#journal`, `#jobEnder` and `#ownedAsyncJobManager`, RecoveryJournal's
 * `#leafWriter`) are read only in the members WRITER_READS lists, only as the object of a call, a test or a listed
 * handoff, and in a nested function only when it is a callback written directly as an argument of a listed call. Real
 * oxlint over scripts/oxlint/fixtures/writer-field-reads: each planted read in `bad` is found at its line, and `good`,
 * which holds every listed member, handoff and callback site in the real forms (and another class's `#journal` in
 * another file), is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture, lintFixtureAsTsPrivate } from "./oxlint";

const SESSION = "packages/coding-agent/src/session/agent-session.ts";
const RECOVERY = "packages/coding-agent/src/session/turn-recovery.ts";

describe("omp/writer-field-reads", () => {
	it("finds each unlisted read, each form that hands the full type on, each escaping callback and each stale entry", async () => {
		const findings = await lintFixture("writer-field-reads", "bad");

		// Each finding's place, and the words in its message that name what broke there.
		const expected: Array<[string, string]> = [
			// The listed handoff of `#jobEnder` to `cancelOwnedAsyncJob` is gone.
			[
				`${SESSION}:55`,
				"HANDOFFS lists AgentSession.cancelAsyncJob handing `#jobEnder` to `cancelOwnedAsyncJob` slot 0",
			],
			// Writer callbacks that escape the member: assigned, stored, passed to an unlisted call, spread into an
			// object, and returned.
			[`${SESSION}:102`, "is read in a function nested in AgentSession.#putBackConversation"],
			[`${SESSION}:103`, "is read in a function nested in AgentSession.#putBackConversation"],
			[`${SESSION}:104`, "is read in a function nested in AgentSession.#putBackConversation"],
			[`${SESSION}:105`, "is read in a function nested in AgentSession.#putBackConversation"],
			[`${SESSION}:107`, "is read in a function nested in AgentSession.#putBackConversation"],
			// Forms that hand the full type on: an alias, an unlisted argument, a spread, a cast, a member taken without
			// its call, and a return.
			[`${SESSION}:117`, "`#journal` is read here other than as the object of a call"],
			[`${SESSION}:119`, "`#journal` is read here other than as the object of a call"],
			[`${SESSION}:120`, "`#journal` is read here other than as the object of a call"],
			[`${SESSION}:121`, "`#journal` is read here other than as the object of a call"],
			[`${SESSION}:122`, "`#journal` is read here other than as the object of a call"],
			[`${SESSION}:124`, "`#journal` is read here other than as the object of a call"],
			// A listed member that no longer reads its field.
			[`${SESSION}:128`, "WRITER_READS lists AgentSession.rollBackMove for `#journal`, which it no longer reads"],
			// A second callback to a listed call that counts one.
			[`${SESSION}:143`, "passes a callback that reads a writer field to `this.#bash.withBranchTransition` beyond"],
			// Reads in members WRITER_READS does not list.
			[`${SESSION}:177`, "`#journal` is read in AgentSession.#peekLeaf, which WRITER_READS does not list"],
			[`${SESSION}:181`, "`#jobEnder` is read in AgentSession.#stopEverything, which WRITER_READS does not list"],
			// A listed callback site whose callback no longer reads the field, and an unlisted mover.
			[`${RECOVERY}:83`, "CALLBACK_SITES counts 1 callback(s) reading a writer field passed to"],
			[`${RECOVERY}:89`, "`#leafWriter` is read in RecoveryJournal.#jumpTo, which WRITER_READS does not list"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/writer-field-reads ${at}`),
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

	it("passes a tree whose writer fields are read only in the listed members and forms", async () => {
		expect(await lintFixture("writer-field-reads", "good")).toEqual([]);
	});

	it("finds the same in each tree when its classes write their private members TypeScript's `private name`", async () => {
		for (const tree of ["bad", "good"]) {
			const { findings, rewritten } = await lintFixtureAsTsPrivate("writer-field-reads", tree);
			expect({ tree, rewritten: rewritten > 0, findings }).toEqual({
				tree,
				rewritten: true,
				findings: await lintFixture("writer-field-reads", tree),
			});
		}
	});
});
