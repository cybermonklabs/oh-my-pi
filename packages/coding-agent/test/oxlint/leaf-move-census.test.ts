/**
 * omp/leaf-move-census (scripts/oxlint/rules/leaf-move-census.mjs): every member of AgentSession and TurnRecovery
 * that moves the active leaf through its session manager is in the census, classified apply, keep or delegates, and
 * no other code of packages/coding-agent/src moves it, under whatever name or type it holds the session manager (a
 * type that names it anywhere, or one of another file the rule cannot read). Real oxlint over
 * scripts/oxlint/fixtures/leaf-move-census: each planted mover in `bad` is found at its line, and `good`, which holds
 * the census's movers and the calls that move no leaf, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SESSION = "packages/coding-agent/src/session/agent-session.ts";
const PLANTED = "packages/coding-agent/src/modes/controllers/planted.ts";
const TYPED = "packages/coding-agent/src/modes/controllers/planted-typed.ts";
const RECOVERY = "packages/coding-agent/src/session/turn-recovery.ts";

describe("omp/leaf-move-census", () => {
	it("finds each unlisted mover, each stale census entry and each leaf move outside the census", async () => {
		const findings = await lintFixture("leaf-move-census", "bad");

		// Each finding's place, and the words in its message that name what broke there.
		const expected: Array<[string, string]> = [
			// Through a receiver typed with a part of the session manager: a `Pick` (the reader's helper), an `Omit`,
			// an alias of a `Pick`, and that alias nested in `Promise<Readonly<…>>`; then a receiver whose type is of
			// another file, which may be a session manager. (`branchTheSession`, typed AgentSession, stays quiet.)
			[`${TYPED}:8`, "`.branch(` moves the active leaf"],
			[`${TYPED}:12`, "`.branch(` moves the active leaf"],
			[`${TYPED}:16`, "`.fork(` moves the active leaf"],
			[`${TYPED}:20`, "`.branch(` moves the active leaf"],
			[`${TYPED}:24`, "whose type this rule cannot read (`SessionJournal`"],
			// Around AgentSession, through a nested session-manager receiver: a branch, and a re-answer that selects
			// its entry.
			[`${PLANTED}:9`, "`.branch(` moves the active leaf"],
			[`${PLANTED}:10`, "`.appendMessageToBranch(` moves the active leaf"],
			// The same under other local names (`journal`, `sm`), and a fork through a name declared a session manager.
			[`${PLANTED}:15`, "`.appendMessageToBranch(` moves the active leaf"],
			[`${PLANTED}:22`, "`.branch(` moves the active leaf"],
			[`${PLANTED}:23`, "`.fork(` moves the active leaf"],
			// The listed #fork is gone.
			[`${SESSION}:9`, "AgentSession.#fork, which is no member of the class"],
			// A delegate that no longer hands one of its movers on.
			[`${SESSION}:12`, "as a delegate no longer calls this.#recovery.dropPersistedAssistantTurnDurably"],
			// A listed keep that moves no leaf any more.
			[`${SESSION}:48`, "AgentSession.#holdConversation, which no longer moves the active leaf"],
			// A delegate that moves the leaf itself.
			[`${SESSION}:53`, "AgentSession.#createCommandContext is in the leaf-move census as delegates"],
			// New movers: a branch, an optional call, a re-answer that selects its entry, options it cannot read, and a
			// branch through the session manager under another local name.
			[`${SESSION}:61`, "AgentSession.#jumpBack moves the active leaf (`.branch(`"],
			[`${SESSION}:65`, "AgentSession.#rewindQuietly moves the active leaf (`.branchWithSummary(`"],
			[`${SESSION}:69`, "AgentSession.#reanswer moves the active leaf (`.appendMessageToBranch(`"],
			[`${SESSION}:73`, "AgentSession.#appendWith moves the active leaf (`.appendMessageToBranch(`"],
			[`${SESSION}:78`, "AgentSession.#jumpThroughAlias moves the active leaf (`.branch(`"],
			// Outside the class.
			[`${SESSION}:83`, "`.resetLeaf(` moves the active leaf"],
			// The file holds no TurnRecovery, so its movers cannot be read; its move is outside the census.
			[`${RECOVERY}:1`, "No class TurnRecovery in this file"],
			[`${RECOVERY}:18`, "`.branch(` moves the active leaf"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/leaf-move-census ${at}`),
		);
		expect(findings.map(({ message }, index) => message.includes(expected[index]![1]))).toEqual(
			expected.map(() => true),
		);
	});

	it("passes a tree that holds exactly the census's movers", async () => {
		expect(await lintFixture("leaf-move-census", "good")).toEqual([]);
	});
});
