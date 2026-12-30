// omp/leaf-move-census: the census of the members that move a session's active leaf through its session manager.
//
// A leaf move gets no instance change: the owner rule reads the branch instead. An owner's report names the entry
// its ask was made at, and `AgentSession.holdsEntry` drops an asker whose turn a move cut, when the report is bound
// (`ownerBinding` in task/executor.ts) and when it is delivered (`sinkTakesJob`). Each mover is classified so a new
// one is read against that check:
//
// - apply: the move can cut an asking prompt, and the check at bind and delivery covers it;
// - keep: the move cannot cut an asking prompt, and why;
// - delegates: the member moves no leaf itself and hands listed movers on (its `calls` still name them).
//
// A leaf move is a call of one of the session manager's leaf-moving members (LEAF_MOVES), or of
// `appendMessageToBranch` with `preserveActiveLeaf: false` (or options the rule cannot read). Code outside
// session-manager.ts holds the session manager as `SessionJournalView`, a type of the same object without these
// members, so `check:types` stops a move through it. The full type is held only where omp/session-manager-census
// counts it, and in the writer fields `AgentSession.#journal` and `RecoveryJournal.#leafWriter`, which
// omp/writer-field-reads lets a listed member read only as the object of a call. So the rule reads syntax, not types:
// - no class of packages/*/src but SessionManager declares the names of MANAGER_ONLY, so a call of one is a leaf
//   move on any receiver, in any file (`const journal = destination.manager; journal.resetLeaf(…)` included), and so
//   is the member taken off its receiver rather than called (`journal.resetLeaf.bind(journal)`,
//   `const { resetLeaf } = journal`);
// - AgentSession, Shell and the tern client declare `branch` and `fork` too, so a call of one of SHARED is a leaf move
//   when it is made on a writer field (`this.#journal.branch(id)`), on a receiver named as a session manager
//   (MANAGER_RECEIVER of lib/writer-views.mjs: `sessionManager.branch(id)`, `config.sessionManager.fork()`,
//   `manager?.branch(id)`), or on a name that takes one of those (`managerAliasTracker` of the same file:
//   `const mgr = manager; mgr.fork()`, `const { manager: mgr } = host; mgr.fork()`), whatever its type, as the rule
//   did before the views: so a full manager that a carrier type hands on, that a scope holds (sdk.ts's
//   `createAgentSessionScoped`), or that a local name takes, is read by its name.
// In `AgentSession` (session/agent-session.ts), and in `TurnRecovery` and the one writer of its rows,
// `RecoveryJournal` (session/turn-recovery.ts), each member that makes a leaf move is in LEAF_MOVERS. RecoveryJournal
// declares `appendEntryCopies` too, so TurnRecovery's call of it is read as a move, which is what it does through the
// journal. Anywhere else in packages/coding-agent/src (outside session-manager.ts, which
// implements the moves) a leaf move is reported: the commands, modes and controllers move the leaf through
// AgentSession (`session.branch`, `navigateTree`, `fork`, `rollBackMove`), and the bash runner appends to the branch a
// command started on without moving the active leaf (`appendMessageKeepingLeaf`). A listed member that no longer moves
// the leaf, or a delegate that no longer makes a call it names, is reported too.
//
// What it cannot see: `branch` or `fork` called on a full session manager held under a name MANAGER_RECEIVER does
// not match and no alias reaches (`const journal = SessionManager.create(…); journal.fork()`); a member called by a
// computed name (`journal[name](…)`) or by reflection; and a class of packages/*/src outside session-manager.ts that
// declares a name of MANAGER_ONLY (a call of it would be read as a leaf move: move the name to SHARED).
import { calledName, calleePath, classMemberTracker, keyName, mergeVisitors, unwrap } from "../lib/class-members.mjs";
import { MANAGER_FILE, managerAliasTracker, ownField, SCOPE, writerFieldsOf } from "../lib/writer-views.mjs";
import { repoPath } from "../repo-path.mjs";

const RULE_FILE = "scripts/oxlint/rules/leaf-move-census.mjs";

/**
 * The session manager's calls that move the active leaf, or rewrite which entries the branch holds:
 * `branch`, `resetLeaf` and `branchWithSummary` set the leaf; `discardEntryDurably` branches past an entry;
 * `restoreState` puts back a snapshot's leaf, and `rollbackMove` puts back the state a failed move started from
 * through it; `appendEntryCopies` re-adds entries a move left off the branch; `createBranchedSession` and `fork` go on
 * in a copy in another file. (`appendMessageToBranch` is read apart: it moves the leaf only with
 * `preserveActiveLeaf: false`.)
 */
const LEAF_MOVES = new Set([
	"branch",
	"resetLeaf",
	"branchWithSummary",
	"discardEntryDurably",
	"restoreState",
	"rollbackMove",
	"appendEntryCopies",
	"createBranchedSession",
	"fork",
]);

/** The leaf-moving members whose names other classes declare too: a move only on a writer field. */
const SHARED = new Set(["branch", "fork"]);

/** The leaf-moving members whose names no class of packages/ but SessionManager declares: a move on any receiver. */
const MANAGER_ONLY = new Set([...[...LEAF_MOVES].filter(name => !SHARED.has(name)), "appendMessageToBranch"]);

const NEVER_CUTS_AN_ASK = "it drops only the newest reply or tool batch of the current turn, and the prompt stays";

/** Per class and file: each member that moves the active leaf, with its class and why. */
const LEAF_MOVERS = {
	AgentSession: {
		file: "packages/coding-agent/src/session/agent-session.ts",
		members: {
			"#navigateTreeInScope": {
				class: "apply",
				why:
					"/tree, and its extension, ACP and RPC callers through navigateTree; an `ask` re-answer lands inside " +
					"the same turn, so it keeps that turn's asker",
			},
			"#applyRewind": {
				class: "apply",
				why:
					"a rewind to the checkpoint or the root keeps an ask made in the checkpoint's own turn and cuts one " +
					"from a later turn; copied sibling calls keep their asks through `copyOf`",
			},
			"#appendRetainedMessage": {
				class: "apply",
				why:
					"re-adds, after a rewind's branch, the sibling calls and results of the rewound batch: the copies " +
					"keep their asks through `copyOf`",
			},
			"#branchIntoNewSession": {
				class: "keep",
				why:
					"branch and fork(entryId) go on in another session file with a new instance: the instance rule " +
					"decides",
			},
			"#branchFromBtw": {
				class: "keep",
				why: "/btw branches at the current leaf into another session file with a new instance",
			},
			"#fork": {
				class: "keep",
				why: "a whole-session fork copies every entry, so each asking entry stays on the branch by id or `copyOf`",
			},
			"#persistRebuiltEvalStateContext": {
				class: "keep",
				why:
					"moves only forward, to an eval-state snapshot that is a child of the current leaf " +
					"(replaceMessagesFromSessionContext, restoreInterruptedTurn)",
			},
			"#putBackConversation": {
				class: "keep",
				why:
					"rolls a failed or refused transition back to the leaf and conversation it started from (the hold " +
					"`#holdConversation` returns calls it)",
			},
			rollBackMove: {
				class: "keep",
				why:
					"rolls a failed /move back to the state it started from (the commands' rollback): a move relocates " +
					"the same conversation and keeps its leaf, so the rollback puts back that same leaf",
			},
			moveSession: {
				class: "keep",
				why:
					"rolls a failed /move back to the state it started from (`rollbackMove`): a move relocates the same " +
					"conversation and keeps its leaf, so the rollback puts back that same leaf",
			},
			"#moveLeaf": {
				class: "apply",
				why:
					"moves the leaf for #navigateTreeInScope and #applyRewind, and back for #restoreLeaf after a refused " +
					"transition: the asker check at bind and delivery covers each move",
			},
			"#createCommandContext": {
				class: "delegates",
				calls: ["this.branch", "this.navigateTree"],
				why: "the extension command context's branch and navigateTree follow AgentSession.branch and navigateTree",
			},
			constructor: {
				class: "delegates",
				calls: [
					"this.#recovery.discardAssistantTurn",
					"this.#recovery.dropPersistedAssistantTurn",
					"this.#recovery.dropPersistedAssistantTurnDurably",
				],
				why: "the agent's hosts into TurnRecovery follow its movers below",
			},
		},
	},
	TurnRecovery: {
		file: "packages/coding-agent/src/session/turn-recovery.ts",
		members: {
			"#discardAssistantTurn": {
				class: "delegates",
				calls: ["this.#journal.discardTurn"],
				why: "it takes the failed turn out through the journal's discardTurn, in the step that read the branch",
			},
			"#restoreFailedAssistantTurn": { class: "apply", why: NEVER_CUTS_AN_ASK },
			"#dropRefusedTurn": {
				class: "delegates",
				calls: ["this.#journal.discardTurn"],
				why: "it takes the refused reply out through the journal's durable discardTurn",
			},
			"#stripForToolReplay": {
				class: "delegates",
				calls: ["this.#journal.moveLeaf"],
				why: "it moves the leaf to the replay's anchor through the journal's moveLeaf, checked at its place",
			},
			dropPersistedAssistantTurnDurably: {
				class: "delegates",
				calls: ["this.#journal.discardTurn"],
				why: "it takes the persisted turn out through the journal's durable discardTurn",
			},
			"#discardAcceptedTerminalEmptyStop": {
				class: "delegates",
				calls: ["this.#journal.moveLeaf"],
				why: "it moves the leaf off the accepted empty stop through the journal's moveLeaf, checked at its place",
			},
		},
	},
	RecoveryJournal: {
		file: "packages/coding-agent/src/session/turn-recovery.ts",
		members: {
			appendTurnAt: {
				class: "apply",
				why:
					"it puts a failed turn back before the rows stored after its place; those rows are copied back after " +
					"it and keep their asks through `copyOf`",
			},
			appendEntryCopies: { class: "apply", why: NEVER_CUTS_AN_ASK },
			moveLeaf: {
				class: "apply",
				why:
					"it drops only the newest reply or tool batch of the current turn (and an accepted empty stop's " +
					"custom prompt); rows stored after the decision's place are copied back and keep their asks through `copyOf`",
			},
			"#moveLeaf": { class: "apply", why: NEVER_CUTS_AN_ASK },
			discardTurn: {
				class: "apply",
				why: "it drops only the failed or refused turn; the rows after it are kept, as copies that keep their asks through `copyOf`",
			},
		},
	},
};

/** Whether an `appendMessageToBranch` call's options (its third argument) select the new entry as the leaf. */
function selectsNewLeaf(call) {
	const options = call.arguments[2];
	if (options === undefined) return false;
	const object = unwrap(options);
	if (object?.type !== "ObjectExpression") return true;
	let selects = false;
	for (const property of object.properties) {
		if (property.type !== "Property") {
			selects = true;
			continue;
		}
		if (keyName(property.key, property.computed) !== "preserveActiveLeaf") continue;
		const value = unwrap(property.value);
		selects = !(value?.type === "Literal" && value.value === true);
	}
	return selects;
}

/** How a finding names a move: the call, or the member taken off the manager. */
const callSite = name => `\`.${name}(\``;
const takenSite = name => `\`.${name}\` (taken off the session manager, to be called elsewhere)`;

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Every member that moves a session's active leaf through its session manager is in the leaf-move " +
				"census, classified apply, keep or delegates.",
		},
		messages: {
			noClass:
				"No class {{className}} in this file: omp/leaf-move-census cannot read its leaf moves. Point the " +
				"rule at the class that holds them.",
			unlisted:
				"{{className}}.{{member}} moves the active leaf ({{site}} through the session manager) and is not " +
				`in the leaf-move census. Add it to LEAF_MOVERS in ${RULE_FILE} as apply (the owner report's asker ` +
				"check at bind and delivery covers the move) or keep (why the move cannot cut an asking prompt); " +
				"delegates is only for a member that moves no leaf itself and hands listed movers on.",
			delegateMoves:
				"{{className}}.{{member}} is in the leaf-move census as delegates but moves the active leaf itself " +
				`({{site}}). Classify it apply or keep in ${RULE_FILE}.`,
			staleMover:
				"The leaf-move census lists {{className}}.{{member}}, which {{why}}. Update LEAF_MOVERS in " +
				`${RULE_FILE}.`,
			outside:
				"{{site}} moves the active leaf through the session manager outside the AgentSession, TurnRecovery and " +
				"RecoveryJournal members the leaf-move census reads. Move the leaf through an AgentSession member, and " +
				`add that member to LEAF_MOVERS in ${RULE_FILE} as apply or keep.`,
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		if (!file.startsWith(SCOPE) || file === MANAGER_FILE) return {};
		const classNames = Object.keys(LEAF_MOVERS).filter(className => LEAF_MOVERS[className].file === file);
		const tracker = classMemberTracker(classNames);
		/** The writer fields of the file's classes: a SHARED name called on one is a leaf move. */
		const fields = writerFieldsOf(file);
		/** The file's names that hold a session manager: a SHARED name called on one of them is a leaf move too. */
		const aliases = managerAliasTracker();
		/** Each leaf move, in source order, with the member it is in; a SHARED one with the receiver to read. */
		const candidates = [];
		/** The member expressions that are a call's callee, so a member read anywhere else is a member taken. */
		const callees = new Set();
		const currentMember = () => {
			let member;
			for (const className of classNames) member ??= tracker.current(className);
			return member;
		};
		const consider = (node, name, receiver, site) => {
			if (MANAGER_ONLY.has(name)) candidates.push({ node, member: currentMember(), site });
			else if (SHARED.has(name)) candidates.push({ node, member: currentMember(), site, receiver });
		};
		return mergeVisitors(classNames.length > 0 ? tracker.visitors : {}, aliases.visitors, {
			CallExpression(node) {
				const member = currentMember();
				if (member) {
					const path = calleePath(node.callee);
					if (path !== undefined) (member.facts.paths ??= new Set()).add(path);
				}
				const callee = unwrap(node.callee);
				if (callee?.type !== "MemberExpression") return;
				callees.add(callee);
				const name = calledName(node.callee);
				if (name === "appendMessageToBranch" && !selectsNewLeaf(node)) return;
				if (name !== undefined) consider(node, name, callee.object, callSite(name));
			},
			MemberExpression(node) {
				if (callees.has(node)) return;
				const name = keyName(node.property, node.computed);
				if (name !== undefined) consider(node, name, node.object, takenSite(name));
			},
			VariableDeclarator(node) {
				if (node.id.type !== "ObjectPattern" || !node.init) return;
				for (const property of node.id.properties) {
					const name = property.type === "Property" ? keyName(property.key, property.computed) : undefined;
					if (name !== undefined) consider(property, name, node.init, takenSite(name));
				}
			},
			"Program:exit"() {
				for (const { node, member, site, receiver } of candidates) {
					// A SHARED name is the session manager's only on a receiver that holds one: a writer field of
					// this file, a manager's name, or a name that takes one.
					if (receiver !== undefined && ownField(receiver, fields) === undefined && !aliases.holds(receiver)) {
						continue;
					}
					if (member) member.facts.move ??= { node, site };
					else context.report({ node, messageId: "outside", data: { site } });
				}
				for (const className of classNames) {
					if (!tracker.found(className)) {
						context.report({ loc: { line: 1, column: 0 }, messageId: "noClass", data: { className } });
						continue;
					}
					const listed = LEAF_MOVERS[className].members;
					const records = tracker.members(className);
					for (const record of records.values()) {
						const found = record.facts.move;
						if (!found) continue;
						const entry = listed[record.key];
						const data = { className, member: record.key, site: found.site };
						if (!entry) context.report({ node: found.node, messageId: "unlisted", data });
						else if (entry.class === "delegates") {
							context.report({ node: found.node, messageId: "delegateMoves", data });
						}
					}
					for (const [key, entry] of Object.entries(listed)) {
						const record = records.get(key);
						let why;
						if (!record) why = "is no member of the class";
						else if (entry.class !== "delegates" && !record.facts.move) why = "no longer moves the active leaf";
						else if (entry.class === "delegates") {
							const missing = entry.calls.filter(call => !record.facts.paths?.has(call));
							if (missing.length > 0) why = `as a delegate no longer calls ${missing.join(", ")}`;
						}
						if (why === undefined) continue;
						const at = record?.node.key ?? record?.node ?? tracker.classNode(className).id;
						context.report({ node: at, messageId: "staleMover", data: { className, member: key, why } });
					}
				}
			},
		});
	},
};
