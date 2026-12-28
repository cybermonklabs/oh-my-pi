/**
 * omp/instance-change-file-moves (scripts/oxlint/rules/instance-change-file-moves.mjs): each change of the session
 * file to another conversation's file gives the session a new instance, unless the change is one of the calls a keep
 * counts. Real oxlint over scripts/oxlint/fixtures/instance-change-file-moves: `bad` plants each way the census
 * breaks (a file change outside a transition, under any name or type of the session manager or a type the rule
 * cannot read, a keep with a call more or
 * fewer than it counts or none, and the session manager's lists gone stale both ways) and each is found at its line;
 * `good`, which holds the census's session manager and its listed keeps, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SESSION = "packages/coding-agent/src/session/agent-session.ts";
const MANAGER = "packages/coding-agent/src/session/session-manager.ts";

describe("omp/instance-change-file-moves", () => {
	it("finds each planted file change outside a transition and each stale census entry", async () => {
		const findings = await lintFixture("instance-change-file-moves", "bad");

		// Each finding's place, and the words in its message that name what broke there.
		const expected: Array<[string, string]> = [
			// The listed startup claim holds one call where the keep counts two.
			["packages/coding-agent/src/main.ts:1", 'counts 2 call(s) at the site "claimOpenedSession"'],
			// Through a receiver typed with a part of the session manager: a `Pick` (the reader's helper), an `Omit`
			// and an alias of a `Pick`; then a receiver whose type is of another file, which may be a session manager.
			// (`newSessionOfTheSession`, typed AgentSession, stays quiet.)
			["packages/coding-agent/src/modes/controllers/planted-typed.ts:8", "planted-typed.ts newSession"],
			["packages/coding-agent/src/modes/controllers/planted-typed.ts:12", "planted-typed.ts newSession"],
			["packages/coding-agent/src/modes/controllers/planted-typed.ts:16", "planted-typed.ts fork"],
			["packages/coding-agent/src/modes/controllers/planted-typed.ts:20", "cannot read (`SessionJournal`"],
			// A branch copy through a nested session-manager receiver, and a computed call on another manager.
			["packages/coding-agent/src/modes/controllers/planted.ts:9", "`.createBranchedSession(`"],
			["packages/coding-agent/src/modes/controllers/planted.ts:10", "`.persistCopy(`"],
			// Through a name declared a session manager: a member taken off it, and a call of a shared entry.
			["packages/coding-agent/src/modes/controllers/planted.ts:14", "`.dropSession` (taken off"],
			["packages/coding-agent/src/modes/controllers/planted.ts:16", "planted.ts newSession"],
			// The listed whole-session fork is gone from the session.
			[`${SESSION}:1`, '"#fork fork"'],
			// A transition that gives no new instance.
			[`${SESSION}:14`, "agent-session.ts #newSession newSession"],
			// Through an optional call and a non-null private receiver.
			[`${SESSION}:23`, "agent-session.ts #reloadFrom setSessionFile"],
			[`${SESSION}:24`, "agent-session.ts #reloadFrom dropSession"],
			// The session manager under another local name.
			[`${SESSION}:30`, "agent-session.ts #restartThroughAlias newSession"],
			// Outside the class: the site is the file and the call.
			[`${SESSION}:35`, "agent-session.ts fork)"],
			// The session manager's lists: a listed file change that is gone (reported at the class), one that no
			// longer assigns the file, one that assigns it unlisted, a stale entry, an unlisted entry, an unlisted
			// static member and a stale one.
			[`${MANAGER}:2`, "MANAGER_FILE_CHANGES lists SessionManager.#moveOffSessionFile"],
			[`${MANAGER}:31`, "SessionManager.#runParentMoveFollow, which no longer assigns"],
			[`${MANAGER}:38`, "SessionManager.#adoptFile assigns #sessionFile but is not in MANAGER_FILE_CHANGES"],
			[`${MANAGER}:63`, "FILE_CHANGE_ENTRIES lists SessionManager.persistCopy"],
			[`${MANAGER}:72`, "SessionManager.adoptSession reaches a move"],
			[`${MANAGER}:105`, "static SessionManager.openForeign reaches a move"],
			[`${MANAGER}:132`, "STATIC_MANAGERS lists SessionManager.inMemory"],
			// The listed /session delete is gone, and a new session from a command is no keep.
			["packages/coding-agent/src/slash-commands/builtin-session.ts:1", '"dropSession"'],
			["packages/coding-agent/src/slash-commands/builtin-session.ts:5", "builtin-session.ts newSession"],
			// A second call at a keep that counts one.
			["packages/coding-agent/src/task/executor.ts:6", "beyond the 1 KEEPS_THE_CONVERSATION counts"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/instance-change-file-moves ${at}`),
		);
		expect(findings.map(({ message }, index) => message.includes(expected[index]![1]))).toEqual(
			expected.map(() => true),
		);
	});

	it("passes a tree whose file changes are in transitions or listed keeps", async () => {
		expect(await lintFixture("instance-change-file-moves", "good")).toEqual([]);
	});
});
