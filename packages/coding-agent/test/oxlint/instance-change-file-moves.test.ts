/**
 * omp/instance-change-file-moves (scripts/oxlint/rules/instance-change-file-moves.mjs): each change of the session
 * file to another conversation's file gives the session a new instance, unless the change keeps the conversation.
 * Real oxlint over scripts/oxlint/fixtures/instance-change-file-moves: `bad` plants each way the census breaks (a
 * file change outside a transition, a stale keep, and the session manager's lists gone stale both ways) and each is
 * found at its line; `good`, which holds the census's session manager and its listed keeps, is clean.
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
			// A branch copy through a nested session-manager receiver, and a computed call on another manager.
			["packages/coding-agent/src/modes/controllers/planted.ts:8", "`.createBranchedSession(`"],
			["packages/coding-agent/src/modes/controllers/planted.ts:9", "`.persistCopy(`"],
			// The listed whole-session fork is gone from the session.
			[`${SESSION}:1`, '"#fork fork"'],
			// A transition that gives no new instance.
			[`${SESSION}:14`, "agent-session.ts #newSession newSession"],
			// Through an optional call and a non-null private receiver.
			[`${SESSION}:23`, "agent-session.ts #reloadFrom setSessionFile"],
			[`${SESSION}:24`, "agent-session.ts #reloadFrom dropSession"],
			// Outside the class: the site is the file and the call.
			[`${SESSION}:29`, "agent-session.ts fork)"],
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
