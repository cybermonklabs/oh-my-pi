// omp/instance-change-file-moves: each change of the session file to another conversation's file gives the session a
// new instance, unless the change keeps the conversation.
//
// The instance is what the owner rule admits an owner's report by: a session that moved to another conversation's
// file and kept its instance would take a report its new conversation never asked for. So:
//
// - In packages/coding-agent/src/session/session-manager.ts, the members of `SessionManager` that set the session
//   file are exactly MANAGER_FILE_CHANGES: a member sets it by assigning `#sessionFile`, or by a call of the journal
//   holder that changes its path (JOURNAL_HOLDER_CHANGES), where `#sessionFile` reads that holder's path. Its
//   `undefined` entries move the session to another conversation's file. The public instance members that reach one of those, through the class's own calls, are
//   exactly FILE_CHANGE_ENTRIES, and the static members that do are exactly STATIC_MANAGERS: a rule linting another
//   file cannot read session-manager.ts, so the entries are a list here, and linting session-manager.ts reports the
//   list once it goes stale.
// - Every other file of packages/coding-agent/src: each call of an entry on a session manager is inside an
//   `AgentSession` member that calls `this.#beginInstanceChange()`, or is one of the calls KEEPS_THE_CONVERSATION
//   counts at its site, with why it keeps the conversation. Code outside session-manager.ts holds the session manager
//   as `SessionJournalView`, a type of the same object without the entries, so `check:types` stops a call through it;
//   the full type is held only where omp/session-manager-census counts it, and in `AgentSession.#journal`, which
//   omp/writer-field-reads lets a listed member read only as the object of a call. So the rule reads syntax, not
//   types: no class of packages/*/src but SessionManager declares an entry other than those of SHARED_ENTRIES, so a
//   call of one is the session manager's on any receiver (a static call `SessionManager.x(` excepted), and so is the
//   entry taken off its receiver rather than called (`sm.dropSession.bind(sm)`, `const { dropSession } = sm`).
//   AgentSession and the extension and hook contexts declare `fork` and `newSession` too, so a call of one of those is
//   the session manager's when it is made on a writer field (`this.#journal.newSession()`), on a receiver named as
//   a session manager (MANAGER_RECEIVER of lib/writer-views.mjs: `sessionManager.fork()`,
//   `config.sessionManager.newSession()`), or on a name that takes one of those (`managerAliasTracker` of the same
//   file: `const mgr = manager; mgr.newSession()`, `const { manager: mgr } = host; mgr.newSession()`), whatever its
//   type. A site with more calls than its keep counts, or fewer, is reported too.
//
// In session-manager.ts a member's call is followed when it is `this.x(` (a member of the caller's staticness),
// `SessionManager.x(` (a static member) or `manager.x(` (an instance member: the manager a static member makes). A
// call on another manager (`clone.x(`) is that manager's, and an instance member's walk never enters a static
// member: a static member makes a manager of its own.
//
// What it cannot see: `fork` or `newSession` called on a full session manager held under a name MANAGER_RECEIVER
// does not match and no alias reaches (`const journal = SessionManager.create(…); journal.newSession()`); an entry
// called by a computed
// name (`sm[name](…)`) or by reflection; in session-manager.ts, a member reached through a manager the walk
// does not follow (a name other than `this`, `SessionManager` or `manager`); and a class of packages/*/src outside
// session-manager.ts that declares an entry other than those of SHARED_ENTRIES (a call of it would be read as the
// session manager's: add the name there).
import {
	calledName,
	callsOwnPrivate,
	classMemberTracker,
	keyName,
	memberName,
	mergeVisitors,
	receiverName,
	unwrap,
} from "../lib/class-members.mjs";
import { managerAliasTracker, ownField, writerFieldsOf } from "../lib/writer-views.mjs";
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
	"#nameMovedJournal": "a move, or a move whose undo failed: the same transcript at the path the move took it to",
	"#leaveJournal":
		"a move off a journal another writer holds or replaced: the same transcript in a file of its own, or the " +
		"copy the parent session's move made of it",
	restoreState: "a transition's rollback: the state the transition left, whose id its instance change puts back",
};

/** The public instance members of `SessionManager` that reach a move to another conversation's file, and how. */
const FILE_CHANGE_ENTRIES = {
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
	"#appendToFile",
	"#open",
	"#openFresh",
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
 * in agent-session.ts, `<entry>` elsewhere): how many calls the site holds, and why each keeps the conversation.
 */
const KEEPS_THE_CONVERSATION = {
	"packages/coding-agent/src/session/agent-session.ts": {
		"#fork fork": {
			sites: 1,
			why: "a whole-session fork copies every entry, and the conversation goes on in the copy",
		},
		"dropActiveSession dropSession": {
			sites: 1,
			why: "/session delete ends the file, not the conversation: the session goes on in memory as the same instance",
		},
	},
	"packages/coding-agent/src/task/executor.ts": {
		dropSession: {
			sites: 1,
			why: "removes the file of a subagent session fork that never became ready: nothing ran in it",
		},
	},
	"packages/coding-agent/src/session/foreign-session-import.ts": {
		persistCopy: {
			sites: 1,
			why: "persists an imported foreign session under a fresh identity: no session runs on the manager the store loaded",
		},
	},
};

/**
 * The entries that other classes declare too (AgentSession's `fork` and `newSession`, the extension and hook
 * contexts' `newSession`): the session manager's only on a receiver that holds one (a writer field, a name of
 * MANAGER_RECEIVER, or a name that takes one). Every other entry of FILE_CHANGE_ENTRIES is
 * declared by SessionManager alone, so a call of it is the session manager's on any receiver.
 */
const SHARED_ENTRIES = new Set(["fork", "newSession"]);

const RULE_FILE = "scripts/oxlint/rules/instance-change-file-moves.mjs";

/**
 * `this.#sessionFile = …` (or `this.sessionFile = …` for a TypeScript `private sessionFile`) or
 * `manager.#sessionFile = …`: the session's own file, or that of the manager a static member makes. A clone's
 * (`clone.#sessionFile = …`) is another manager's file.
 */
function sessionFileAssigned(node) {
	const left = unwrap(node.left);
	if (left?.type !== "MemberExpression") return false;
	const object = unwrap(left.object);
	return (
		(object?.type === "ThisExpression" || (object?.type === "Identifier" && object.name === "manager")) &&
		memberName(left) === "#sessionFile"
	);
}

/** The calls of the session's journal holder (`this.#journalHolder.x(`) that change its path, the session file. */
const JOURNAL_HOLDER_CHANGES = new Set(["firstOpen", "leave", "nothingToOwe", "restore", "startSession"]);

/**
 * `this.#journalHolder.x(…)` or `manager.#journalHolder.x(…)` for a call x of JOURNAL_HOLDER_CHANGES: a change of the
 * session file, as an assignment of `#sessionFile` is ({@link sessionFileAssigned}).
 */
function sessionFileChangedByHolder(call) {
	const callee = unwrap(call.callee);
	if (callee?.type !== "MemberExpression" || !JOURNAL_HOLDER_CHANGES.has(memberName(callee))) return false;
	const holder = unwrap(callee.object);
	if (holder?.type !== "MemberExpression" || memberName(holder) !== "#journalHolder") return false;
	const object = unwrap(holder.object);
	return object?.type === "ThisExpression" || (object?.type === "Identifier" && object.name === "manager");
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
				"SessionManager.{{member}} sets the session file but is not in MANAGER_FILE_CHANGES. " +
				`Add it to ${RULE_FILE}: undefined when it moves the session to another conversation's file, ` +
				"else why it keeps the conversation.",
			staleAssign:
				"MANAGER_FILE_CHANGES lists SessionManager.{{member}}, which no longer sets the session file. " +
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
				"{{what}} moves the session to another conversation's file ({{site}}). Call it from an " +
				"AgentSession transition that calls this.#beginInstanceChange(), which cancels or retires the " +
				`owner's jobs, or add the site to KEEPS_THE_CONVERSATION in ${RULE_FILE} with why it keeps the ` +
				"conversation.",
			staleKeep:
				'KEEPS_THE_CONVERSATION lists the site "{{site}}" in this file, which no longer calls a file-change ' +
				`entry there. Remove it from ${RULE_FILE}.`,
			moreKeep:
				'{{what}} at the site "{{site}}" is a call beyond the {{expected}} KEEPS_THE_CONVERSATION counts there ' +
				`in ${RULE_FILE}: a keep covers only the calls it counts. Make this call in an AgentSession transition ` +
				"that calls this.#beginInstanceChange(), or count it at the site with why it keeps the conversation.",
			fewerKeep:
				'KEEPS_THE_CONVERSATION counts {{expected}} call(s) at the site "{{site}}" in this file, which holds ' +
				`{{found}}. Update the count in ${RULE_FILE}.`,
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
					if (sessionFileChangedByHolder(node)) member.facts.assigns = true;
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
		const tracker = classMemberTracker(["AgentSession"]);
		/** The writer fields of the file's classes: a shared entry called on one is the session manager's. */
		const fields = writerFieldsOf(file);
		/** The file's names that hold a session manager: a shared entry called on one of them is its own too. */
		const aliases = managerAliasTracker();
		/** Each call or taking of an entry, in source order, with the AgentSession member it is in. */
		const sites = [];
		/** The member expressions that are a call's callee, so a member read anywhere else is a member taken. */
		const callees = new Set();
		const consider = (node, entry, receiver, what) => {
			if (!Object.hasOwn(FILE_CHANGE_ENTRIES, entry)) return;
			const object = unwrap(receiver);
			// `SessionManager.x(` is a static member's call, which makes a manager of its own.
			if (object?.type === "Identifier" && object.name === "SessionManager") return;
			const member = file === SESSION_FILE ? tracker.current("AgentSession") : undefined;
			// A shared entry is the session manager's only on a receiver that holds one, read at `Program:exit`.
			sites.push({ node, entry, member, what, receiver: SHARED_ENTRIES.has(entry) ? receiver : undefined });
		};
		return mergeVisitors(file === SESSION_FILE ? tracker.visitors : {}, aliases.visitors, {
			CallExpression(node) {
				const member = file === SESSION_FILE ? tracker.current("AgentSession") : undefined;
				if (member && callsOwnPrivate(node, "beginInstanceChange")) member.facts.begins = true;
				const callee = unwrap(node.callee);
				if (callee?.type !== "MemberExpression") return;
				callees.add(callee);
				const entry = calledName(node.callee);
				if (entry !== undefined) consider(node, entry, callee.object, `\`.${entry}(\``);
			},
			MemberExpression(node) {
				if (callees.has(node)) return;
				const entry = keyName(node.property, node.computed);
				if (entry !== undefined)
					consider(node, entry, node.object, `\`.${entry}\` (taken off the session manager)`);
			},
			VariableDeclarator(node) {
				if (node.id.type !== "ObjectPattern" || !node.init) return;
				for (const property of node.id.properties) {
					const entry = property.type === "Property" ? keyName(property.key, property.computed) : undefined;
					if (entry !== undefined)
						consider(property, entry, node.init, `\`.${entry}\` (taken off the session manager)`);
				}
			},
			"Program:exit"() {
				/** The calls outside a transition, by site. */
				const bySite = new Map();
				for (const { node, entry, member, what, receiver } of sites) {
					if (receiver !== undefined && ownField(receiver, fields) === undefined && !aliases.holds(receiver)) {
						continue;
					}
					if (member?.facts.begins) continue;
					const site = member ? `${member.key} ${entry}` : entry;
					if (!bySite.has(site)) bySite.set(site, []);
					bySite.get(site).push({ node, what });
				}
				for (const [site, calls] of bySite) {
					const keep = keeps[site];
					if (!Object.hasOwn(keeps, site)) {
						for (const { node, what } of calls) {
							context.report({ node, messageId: "unclassified", data: { what, site: `${file} ${site}` } });
						}
						continue;
					}
					for (const { node, what } of calls.slice(keep.sites)) {
						context.report({ node, messageId: "moreKeep", data: { what, site, expected: keep.sites } });
					}
					if (calls.length < keep.sites) {
						const data = { site, expected: keep.sites, found: calls.length };
						context.report({ loc: { line: 1, column: 0 }, messageId: "fewerKeep", data });
					}
				}
				for (const site of Object.keys(keeps)) {
					if (!bySite.has(site)) {
						context.report({ loc: { line: 1, column: 0 }, messageId: "staleKeep", data: { site } });
					}
				}
			},
		});
	},
};
