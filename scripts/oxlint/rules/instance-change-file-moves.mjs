// omp/instance-change-file-moves: each change of the session file to another conversation's file gives the session a
// new instance, unless the change keeps the conversation.
//
// The instance is what the owner rule admits an owner's report by: a session that moved to another conversation's
// file and kept its instance would take a report its new conversation never asked for. So:
//
// - In packages/coding-agent/src/session/session-manager.ts, the members of `SessionManager` that assign
//   `#sessionFile` are exactly MANAGER_FILE_CHANGES. Its `undefined` entries move the session to another
//   conversation's file. The public instance members that reach one of those, through the class's own calls, are
//   exactly FILE_CHANGE_ENTRIES, and the static members that do are exactly STATIC_MANAGERS: a rule linting another
//   file cannot read session-manager.ts, so the entries are a list here, and linting session-manager.ts reports the
//   list once it goes stale.
// - Every other file of packages/coding-agent/src: each call of an entry on a session manager (a receiver named
//   `…sessionManager` or `…manager`/`…Manager`, not the class `SessionManager`; a receiver named otherwise is not
//   seen) is inside an `AgentSession` member that calls `this.#beginInstanceChange()`, or is listed in
//   KEEPS_THE_CONVERSATION with why it keeps the conversation. A listed keep whose call is gone is reported too.
//
// In session-manager.ts a member's call is followed when it is `this.x(` (a member of the caller's staticness),
// `SessionManager.x(` (a static member) or `manager.x(` (an instance member: the manager a static member makes). A
// call on another manager (`clone.x(`) is that manager's, and an instance member's walk never enters a static
// member: a static member makes a manager of its own.
import {
	calledName,
	callsOwnPrivate,
	classMemberTracker,
	mergeVisitors,
	receiverName,
	unwrap,
} from "../lib/class-members.mjs";
import { repoPath } from "../repo-path.mjs";

const SCOPE = "packages/coding-agent/src/";
const MANAGER_FILE = "packages/coding-agent/src/session/session-manager.ts";
const SESSION_FILE = "packages/coding-agent/src/session/agent-session.ts";

/**
 * Each member of `SessionManager` that assigns its session file. `undefined`: it moves the session to another
 * conversation's file. Text: it keeps the conversation, and why.
 */
const MANAGER_FILE_CHANGES = {
	"#resetToNewSession": undefined,
	"#loadSessionFile": undefined,
	"#endDroppedSessionFile": undefined,
	createBranchedSession: undefined,
	fork: undefined,
	"#moveTo": "a move: the same transcript in another directory",
	"#moveOffSessionFile": "a move off a file another process writes: the same transcript in a file of its own",
	"#runParentMoveFollow": "follows the parent session's move: the same transcript in the moved directory",
	restoreState: "a transition's rollback: the state the transition left, whose id its instance change puts back",
};

/** The public instance members of `SessionManager` that reach a move to another conversation's file, and how. */
const FILE_CHANGE_ENTRIES = {
	claimOpenedSession:
		"re-reads the file another process wrote (#reloadIfWrittenElsewhere), loading it again (#loadSessionFile)",
	createBranchedSession: "copies the branch to a new session file",
	dropSession: "ends the session's file (#endDroppedSessionFile)",
	fork: "copies the whole session to a new session file",
	newSession: "starts a new session file (#resetToNewSession)",
	persistCopy: "persists a copy as a new session file (#resetToNewSession)",
	setSessionFile: "loads another session file (#setSessionFile, #loadSessionFile)",
};

/** Why the static members of `SessionManager` that reach a file change are no transition of a running session. */
const STATIC_MANAGER_REASON = "a static member makes a manager of its own: no session runs on it yet";

/** The static members of `SessionManager` that reach a file change, each through a manager of its own. */
const STATIC_MANAGERS = [
	"#open",
	"appendCustomEntriesToFile",
	"continueRecent",
	"create",
	"createWithSessionId",
	"forkFrom",
	"inMemory",
	"open",
	"openRelocated",
	"renameSessionTitle",
];

/**
 * The calls of a file-change entry that keep the conversation, by file, then by site (`<AgentSession member> <entry>`
 * in agent-session.ts, `<entry>` elsewhere), with why.
 */
const KEEPS_THE_CONVERSATION = {
	"packages/coding-agent/src/session/agent-session.ts": {
		"#fork fork": "a whole-session fork copies every entry, and the conversation goes on in the copy",
	},
	"packages/coding-agent/src/slash-commands/builtin-session.ts": {
		dropSession:
			"/session delete ends the file, not the conversation: the session goes on in memory as the same instance",
	},
	"packages/coding-agent/src/task/executor.ts": {
		dropSession: "removes the file of a subagent session fork that never became ready: nothing ran in it",
	},
	"packages/coding-agent/src/main.ts": {
		claimOpenedSession: "claims the session startup opened, before any session runs on it",
	},
};

const MANAGER_RECEIVER = /(?:sessionManager|[mM]anager)$/;
const RULE_FILE = "scripts/oxlint/rules/instance-change-file-moves.mjs";

/**
 * `this.#sessionFile = …` or `manager.#sessionFile = …`: the session's own file, or that of the manager a static
 * member makes. A clone's (`clone.#sessionFile = …`) is another manager's file.
 */
function sessionFileAssigned(node) {
	const left = unwrap(node.left);
	if (left?.type !== "MemberExpression") return false;
	const object = unwrap(left.object);
	return (
		(object?.type === "ThisExpression" || (object?.type === "Identifier" && object.name === "manager")) &&
		left.property.type === "PrivateIdentifier" &&
		left.property.name === "sessionFile"
	);
}

/** The record key a call in a member (static when `fromStatic`) names among `records`; undefined when none. */
function managerCallee(call, fromStatic, records) {
	const name = calledName(call.callee);
	if (name === undefined) return undefined;
	const receiver = receiverName(call.callee);
	let key;
	if (receiver === "this") key = fromStatic ? `static ${name}` : name;
	else if (receiver === "SessionManager") key = `static ${name}`;
	else if (receiver === "manager") key = name;
	return key !== undefined && records.has(key) ? key : undefined;
}

function checkManager(context, tracker) {
	if (!tracker.found("SessionManager")) {
		context.report({ loc: { line: 1, column: 0 }, messageId: "noManagerClass" });
		return;
	}
	const records = tracker.members("SessionManager");
	const classNode = tracker.classNode("SessionManager");
	const where = key => (records.get(key)?.node.key ? { node: records.get(key).node.key } : { node: classNode.id });

	// The members that assign the session file.
	const assigning = new Set([...records.values()].filter(record => record.facts.assigns).map(record => record.key));
	for (const key of assigning) {
		if (!Object.hasOwn(MANAGER_FILE_CHANGES, key)) {
			context.report({ ...where(key), messageId: "unlistedAssign", data: { member: key } });
		}
	}
	for (const key of Object.keys(MANAGER_FILE_CHANGES)) {
		if (!assigning.has(key)) context.report({ ...where(key), messageId: "staleAssign", data: { member: key } });
	}

	// The members that reach a move to another conversation's file.
	const leaving = new Set(Object.keys(MANAGER_FILE_CHANGES).filter(key => MANAGER_FILE_CHANGES[key] === undefined));
	const reaches = start => {
		const instanceOnly = !records.get(start).static;
		const seen = new Set([start]);
		const stack = [start];
		while (stack.length > 0) {
			const key = stack.pop();
			if (leaving.has(key) && !records.get(key).static) return true;
			for (const next of records.get(key).facts.calls ?? []) {
				if (seen.has(next) || (instanceOnly && records.get(next).static)) continue;
				seen.add(next);
				stack.push(next);
			}
		}
		return false;
	};
	const entries = new Set();
	const statics = new Set();
	for (const record of records.values()) {
		if (!reaches(record.key)) continue;
		if (record.static) statics.add(record.name);
		else if (!record.name.startsWith("#")) entries.add(record.name);
	}
	for (const name of entries) {
		if (!Object.hasOwn(FILE_CHANGE_ENTRIES, name)) {
			context.report({ ...where(name), messageId: "unlistedEntry", data: { member: name } });
		}
	}
	for (const name of Object.keys(FILE_CHANGE_ENTRIES)) {
		if (!entries.has(name)) context.report({ ...where(name), messageId: "staleEntry", data: { member: name } });
	}
	for (const name of statics) {
		if (!STATIC_MANAGERS.includes(name)) {
			context.report({ ...where(`static ${name}`), messageId: "unlistedStatic", data: { member: name } });
		}
	}
	for (const name of STATIC_MANAGERS) {
		if (!statics.has(name)) {
			context.report({ ...where(`static ${name}`), messageId: "staleStatic", data: { member: name } });
		}
	}
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Each change of the session file to another conversation's file gives the session a new instance, " +
				"unless the change keeps the conversation.",
		},
		messages: {
			noManagerClass:
				"No class SessionManager in this file: omp/instance-change-file-moves cannot read the session " +
				"manager's file changes. Point the rule at the class that holds them.",
			unlistedAssign:
				"SessionManager.{{member}} assigns #sessionFile but is not in MANAGER_FILE_CHANGES. " +
				`Add it to ${RULE_FILE}: undefined when it moves the session to another conversation's file, ` +
				"else why it keeps the conversation.",
			staleAssign:
				"MANAGER_FILE_CHANGES lists SessionManager.{{member}}, which no longer assigns #sessionFile. " +
				`Remove it from ${RULE_FILE}.`,
			unlistedEntry:
				"SessionManager.{{member}} reaches a move to another conversation's file and is not in " +
				`FILE_CHANGE_ENTRIES, so its callers go unchecked. Add it to ${RULE_FILE} with the move it reaches.`,
			staleEntry:
				"FILE_CHANGE_ENTRIES lists SessionManager.{{member}}, which no longer reaches a move to another " +
				`conversation's file. Remove it from ${RULE_FILE}.`,
			unlistedStatic:
				"The static SessionManager.{{member}} reaches a move to another conversation's file and is not in " +
				`STATIC_MANAGERS. Add it to ${RULE_FILE} if it makes a manager of its own (${STATIC_MANAGER_REASON}); ` +
				"else make the move through an instance member.",
			staleStatic:
				"STATIC_MANAGERS lists SessionManager.{{member}}, which is no longer a static member reaching a move " +
				`to another conversation's file. Remove it from ${RULE_FILE}.`,
			unclassified:
				"`.{{entry}}(` moves the session to another conversation's file ({{site}}). Call it from an " +
				"AgentSession transition that calls this.#beginInstanceChange(), which cancels or retires the " +
				`owner's jobs, or add the site to KEEPS_THE_CONVERSATION in ${RULE_FILE} with why it keeps the ` +
				"conversation.",
			staleKeep:
				'KEEPS_THE_CONVERSATION lists the site "{{site}}" in this file, which no longer calls a file-change ' +
				`entry there. Remove it from ${RULE_FILE}.`,
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		if (!file.startsWith(SCOPE)) return {};
		if (file === MANAGER_FILE) {
			const tracker = classMemberTracker(["SessionManager"]);
			return mergeVisitors(tracker.visitors, {
				AssignmentExpression(node) {
					const member = tracker.current("SessionManager");
					if (member && sessionFileAssigned(node)) member.facts.assigns = true;
				},
				CallExpression(node) {
					const member = tracker.current("SessionManager");
					if (!member) return;
					(member.facts.pending ??= []).push(node);
				},
				"Program:exit"() {
					const records = tracker.members("SessionManager");
					for (const record of records.values()) {
						record.facts.calls = new Set(
							(record.facts.pending ?? [])
								.map(call => managerCallee(call, record.static, records))
								.filter(key => key !== undefined),
						);
					}
					checkManager(context, tracker);
				},
			});
		}

		const keeps = KEEPS_THE_CONVERSATION[file] ?? {};
		const kept = new Set();
		const tracker = classMemberTracker(["AgentSession"]);
		/** Calls inside an AgentSession member, judged once the member is read whole. */
		const sessionCalls = [];
		const classify = (node, entry, site) => {
			if (Object.hasOwn(keeps, site)) kept.add(site);
			else context.report({ node, messageId: "unclassified", data: { entry, site: `${file} ${site}` } });
		};
		return mergeVisitors(file === SESSION_FILE ? tracker.visitors : {}, {
			CallExpression(node) {
				const member = file === SESSION_FILE ? tracker.current("AgentSession") : undefined;
				if (member && callsOwnPrivate(node, "beginInstanceChange")) member.facts.begins = true;
				const entry = calledName(node.callee);
				if (entry === undefined || !Object.hasOwn(FILE_CHANGE_ENTRIES, entry)) return;
				const receiver = receiverName(node.callee);
				if (receiver === undefined || receiver === "SessionManager" || !MANAGER_RECEIVER.test(receiver)) return;
				if (member) sessionCalls.push({ node, entry, member });
				else classify(node, entry, entry);
			},
			"Program:exit"() {
				for (const { node, entry, member } of sessionCalls) {
					if (!member.facts.begins) classify(node, entry, `${member.key} ${entry}`);
				}
				for (const site of Object.keys(keeps)) {
					if (!kept.has(site)) {
						context.report({ loc: { line: 1, column: 0 }, messageId: "staleKeep", data: { site } });
					}
				}
			},
		});
	},
};
