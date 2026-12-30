/**
 * omp/leaf-move-census (scripts/oxlint/rules/leaf-move-census.mjs): every member of AgentSession, TurnRecovery and
 * RecoveryJournal that moves the active leaf through its session manager is in the census, classified apply, keep or delegates, and
 * no other code of packages/coding-agent/src moves it. The rule reads syntax: a name only the session manager declares
 * (`resetLeaf`, `appendMessageToBranch`, …) is a move on any receiver, and `branch` or `fork` is one on a writer field
 * (`this.#journal`) or on a receiver named as a session manager (`sessionManager`, `config.sessionManager`, `manager`). Real oxlint over scripts/oxlint/fixtures/leaf-move-census: each planted mover in `bad` is found at
 * its line, and `good`, which holds the census's movers and the calls that move no leaf (a write journal's `branch`,
 * a shell's `branch`, a helper that reads `getLeafId` off a `Pick`), is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture, lintFixtureAsTsPrivate } from "./oxlint";

const SESSION = "packages/coding-agent/src/session/agent-session.ts";
const PLANTED = "packages/coding-agent/src/modes/controllers/planted.ts";
const RECOVERY = "packages/coding-agent/src/session/turn-recovery.ts";
const SDK = "packages/coding-agent/src/sdk.ts";
const CARRIER = "packages/coding-agent/src/tools/carrier-probe.ts";

describe("omp/leaf-move-census", () => {
	it("finds each unlisted mover, each stale census entry and each leaf move outside the census", async () => {
		const findings = await lintFixture("leaf-move-census", "bad");

		// Each finding's place, and the words in its message that name what broke there.
		const expected: Array<[string, string]> = [
			// Around AgentSession: a branch on a receiver named as a session manager (`ctx.sessionManager`), and on any
			// receiver a re-answer that selects its entry, the same under another local name, a reset, and a leaf-moving
			// member taken off the manager.
			[`${PLANTED}:9`, "`.branch(` moves the active leaf"],
			[`${PLANTED}:10`, "`.appendMessageToBranch(` moves the active leaf"],
			[`${PLANTED}:15`, "`.appendMessageToBranch(` moves the active leaf"],
			[`${PLANTED}:21`, "`.resetLeaf(` moves the active leaf"],
			[`${PLANTED}:22`, "`.branchWithSummary` (taken off the session manager"],
			// Closures over the full manager a scope holds by name (createAgentSessionScoped's shape): a branch and a fork.
			[`${SDK}:6`, "`.branch(` moves the active leaf"],
			[`${SDK}:7`, "`.fork(` moves the active leaf"],
			// The listed #fork and rollBackMove are gone.
			[`${SESSION}:9`, "AgentSession.#fork, which is no member of the class"],
			[`${SESSION}:9`, "AgentSession.rollBackMove, which is no member of the class"],
			// A delegate that no longer hands one of its movers on.
			[`${SESSION}:13`, "as a delegate no longer calls this.#recovery.dropPersistedAssistantTurnDurably"],
			// A listed keep that moves no leaf any more.
			[`${SESSION}:58`, "AgentSession.#putBackConversation, which no longer moves the active leaf"],
			// A delegate that moves the leaf itself.
			[`${SESSION}:61`, "AgentSession.#createCommandContext is in the leaf-move census as delegates"],
			// New movers on the writer field: a branch, one through `!`, a re-answer that selects its entry, options it
			// cannot read, a reset through another local name, a member taken off the field, and a fork.
			[`${SESSION}:69`, "AgentSession.#jumpBack moves the active leaf (`.branch(`"],
			[`${SESSION}:73`, "AgentSession.#rewindQuietly moves the active leaf (`.branchWithSummary(`"],
			[`${SESSION}:77`, "AgentSession.#reanswer moves the active leaf (`.appendMessageToBranch(`"],
			[`${SESSION}:81`, "AgentSession.#appendWith moves the active leaf (`.appendMessageToBranch(`"],
			[`${SESSION}:87`, "AgentSession.#resetThroughAlias moves the active leaf (`.resetLeaf(`"],
			[`${SESSION}:92`, "AgentSession.#takeTheMove moves the active leaf (`.resetLeaf` (taken off"],
			[`${SESSION}:98`, "AgentSession.#forkQuietly moves the active leaf (`.fork(`"],
			// Outside the class.
			[`${SESSION}:118`, "`.resetLeaf(` moves the active leaf"],
			// The file holds no TurnRecovery and no RecoveryJournal, so their movers cannot be read; its move is outside
			// the census.
			[`${RECOVERY}:1`, "No class TurnRecovery in this file"],
			[`${RECOVERY}:1`, "No class RecoveryJournal in this file"],
			[`${RECOVERY}:18`, "`.resetLeaf(` moves the active leaf"],
			// A new function on the full manager a carrier type hands on (`config.sessionManager`), and on one taken by
			// a manager's name: called, called optionally, and taken off it. (A shell's `branch` and `fork`, at :20 and
			// :21, stay quiet.)
			[`${CARRIER}:6`, "`.branch(` moves the active leaf"],
			[`${CARRIER}:7`, "`.fork(` moves the active leaf"],
			[`${CARRIER}:12`, "`.branch(` moves the active leaf"],
			[`${CARRIER}:14`, "`.fork` (taken off the session manager"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/leaf-move-census ${at}`),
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

	it("passes a tree that holds exactly the census's movers", async () => {
		expect(await lintFixture("leaf-move-census", "good")).toEqual([]);
	});

	it("finds the same in each tree when its classes write their private members TypeScript's `private name`", async () => {
		for (const tree of ["bad", "good"]) {
			const { findings, rewritten } = await lintFixtureAsTsPrivate("leaf-move-census", tree);
			expect({ tree, rewritten: rewritten > 0, findings }).toEqual({
				tree,
				rewritten: true,
				findings: await lintFixture("leaf-move-census", tree),
			});
		}
	});
});
