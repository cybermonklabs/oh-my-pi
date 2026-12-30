/**
 * omp/instance-change-file-moves (scripts/oxlint/rules/instance-change-file-moves.mjs): each change of the session
 * file to another conversation's file gives the session a new instance, unless the change is one of the calls a keep
 * counts. The rule reads syntax: an entry only the session manager declares (`setSessionFile`, `dropSession`, …) is
 * its own on any receiver, and `fork` or `newSession` is on a writer field (`this.#journal`) or on a receiver named as
 * a session manager (`sessionManager`, `config.sessionManager`, `manager`). Real oxlint over
 * scripts/oxlint/fixtures/instance-change-file-moves: `bad` plants each way the census breaks (a file change outside a
 * transition, called, called by a literal key or taken off the manager, under any local name; a keep with a call more
 * than it counts, or none; and the session manager's lists gone stale both ways) and each is found at its line;
 * `good`, which holds the census's session manager and its listed keeps, is clean. No keep counts more than one call,
 * so none can hold fewer than it counts but more than none. The startup claim reads the journal again and takes in what
 * another writer wrote there, so it is no entry: `good` calls it twice outside a transition. A member sets the session
 * file by assigning `#sessionFile` or by a call of its journal holder that changes the holder's path
 * (`this.#journalHolder.startSession(`, `leave(`, …): `bad` plants one of each unlisted, and `good` lists one of each.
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
			// A branch copy through a nested session-manager receiver, a call by a literal key on another manager, and
			// a member taken off one. (A shared entry off a name that is no writer field and no manager's name, at :17,
			// stays quiet.)
			["packages/coding-agent/src/modes/controllers/planted.ts:9", "`.createBranchedSession(`"],
			["packages/coding-agent/src/modes/controllers/planted.ts:10", "`.persistCopy(`"],
			["packages/coding-agent/src/modes/controllers/planted.ts:14", "`.dropSession` (taken off"],
			// Closures over the full manager a scope holds by name (createAgentSessionScoped's shape): a fork and a new
			// session.
			["packages/coding-agent/src/sdk.ts:7", "sdk.ts fork)"],
			["packages/coding-agent/src/sdk.ts:8", "sdk.ts newSession)"],
			// The listed whole-session fork is gone from the session.
			[`${SESSION}:1`, '"#fork fork"'],
			// A transition that gives no new instance.
			[`${SESSION}:17`, "agent-session.ts #newSession newSession"],
			// Through an optional call and a non-null writer field.
			[`${SESSION}:26`, "agent-session.ts #reloadFrom setSessionFile"],
			[`${SESSION}:27`, "agent-session.ts #reloadFrom dropSession"],
			// The writer field under another local name, and an entry taken off it.
			[`${SESSION}:34`, "agent-session.ts #reloadThroughAlias setSessionFile"],
			[`${SESSION}:40`, "agent-session.ts #takeTheDrop dropSession"],
			// Outside the class: the site is the file and the call.
			[`${SESSION}:51`, "agent-session.ts createBranchedSession)"],
			// The session manager's lists: a listed file change that is gone (reported at the class), one that no
			// longer sets the file, one that assigns it unlisted and one that sets it through the journal holder
			// unlisted, a stale entry, an unlisted entry, an unlisted static member and a stale one.
			[`${MANAGER}:2`, "MANAGER_FILE_CHANGES lists SessionManager.#leaveJournal"],
			[`${MANAGER}:28`, "SessionManager.#nameMovedJournal, which no longer sets the session file"],
			[`${MANAGER}:35`, "SessionManager.#adoptFile sets the session file but is not in MANAGER_FILE_CHANGES"],
			[`${MANAGER}:60`, "FILE_CHANGE_ENTRIES lists SessionManager.persistCopy"],
			[`${MANAGER}:69`, "SessionManager.adoptSession reaches a move"],
			[`${MANAGER}:80`, "SessionManager.#takeHeldFile sets the session file but is not in MANAGER_FILE_CHANGES"],
			[`${MANAGER}:114`, "static SessionManager.openForeign reaches a move"],
			[`${MANAGER}:141`, "STATIC_MANAGERS lists SessionManager.inMemory"],
			// A command that drops the file itself: /session delete is a keep only through the session.
			["packages/coding-agent/src/slash-commands/builtin-session.ts:6", "builtin-session.ts dropSession"],
			["packages/coding-agent/src/slash-commands/builtin-session.ts:7", "builtin-session.ts newSession)"],
			// A second call at a keep that counts one.
			["packages/coding-agent/src/task/executor.ts:6", "beyond the 1 KEEPS_THE_CONVERSATION counts"],
			// A new function on the full manager a carrier type hands on (`config.sessionManager`), and on one taken by
			// a manager's name: called through a cast, and taken off it. (A shell's `fork`, at :21, stays quiet.)
			["packages/coding-agent/src/tools/carrier-probe.ts:7", "carrier-probe.ts fork)"],
			["packages/coding-agent/src/tools/carrier-probe.ts:8", "carrier-probe.ts newSession)"],
			["packages/coding-agent/src/tools/carrier-probe.ts:13", "carrier-probe.ts newSession)"],
			["packages/coding-agent/src/tools/carrier-probe.ts:14", "`.fork` (taken off"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/instance-change-file-moves ${at}`),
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

	it("passes a tree whose file changes are in transitions or listed keeps", async () => {
		expect(await lintFixture("instance-change-file-moves", "good")).toEqual([]);
	});
});
