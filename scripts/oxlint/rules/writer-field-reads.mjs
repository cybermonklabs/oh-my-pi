// omp/writer-field-reads: the private fields that hold a full type beside a view of the same object are read only
// where a table lists them, and only in forms that hand the full type to no one.
//
// AgentSession (session/agent-session.ts) holds its session manager twice: `sessionManager`, the view
// (`SessionJournalView`), and `#journal`, the full `SessionManager`; its job manager as `#asyncJobManager`, the view,
// and `#jobEnder` and `#ownedAsyncJobManager`, full. TurnRecovery (session/turn-recovery.ts) holds the view through
// its host; the one writer of its recovery and retry rows, RecoveryJournal (the same file), holds the full manager
// as `#leafWriter`, handed on by TurnRecovery's constructor. The writers (the leaf moves, the file changes, the
// transcript's release, the job endings) are reachable only through these fields, so this rule holds where they are
// read:
// - each read of a field is in a member that WRITER_READS lists for it, with why the member needs the writer;
// - a read is the object of a call (`this.#journal.branch(id)`, `this.#jobEnder?.cancelAll(…)`), a test
//   (`if (this.#ownedAsyncJobManager)`, `this.#jobEnder === undefined`), or a handoff HANDOFFS lists (the argument at
//   one slot of one callee, or the getter's `return this.#jobEnder`). An alias, another argument, a return, a spread,
//   a cast or a member taken without its call is reported: each hands the full type on where no rule reads it;
// - a read in a function nested in the member is allowed only when each function between the read and the member is
//   a callback written directly as an argument of a call that CALLBACK_SITES lists. A writer callback that is
//   assigned, stored, returned or spread is reported;
// - a listed member that no longer reads its field, and a listed callback site with no such read, are reported.
// The leaf-move census, the file-move census and the job-ending rule classify the calls made on these fields.
//
// What it cannot see: a read by reflection (`Reflect.get`, a property descriptor), and a read through a key built at
// run time; another class that declares a field of one of these names (the census of full-type holders,
// omp/session-manager-census, reports a new holder of `SessionManager`).
import { calleePath, classMemberTracker, mergeVisitors } from "../lib/class-members.mjs";
import {
	bare,
	FIRST_LINE,
	isAssigned,
	privateName,
	startOf,
	valueParent,
	writerClassesOf,
	writerFieldsOf,
} from "../lib/writer-views.mjs";
import { repoPath } from "../repo-path.mjs";

const RULE_FILE = "scripts/oxlint/rules/writer-field-reads.mjs";

/** Per class, per field: each member that reads the field, with why it needs the writer. */
const WRITER_READS = {
	AgentSession: {
		"#journal": {
			constructor:
				"Reads the rollback count the session starts with, and hands the manager to TurnRecovery, which moves the " +
				"leaf for the turn it recovers.",
			"#doDispose":
				"Seals the writer before the final close (`seal`), and hands the manager to `cleanupEmptyMoveSession`, " +
				"which deletes the empty file a move left.",
			"#persistRebuiltEvalStateContext": "Moves the leaf to the eval-state entry it found persisted (`branch`).",
			"#putBackConversation":
				"Puts the manager back to the checkpoint when a failed transition restores its conversation (`restoreState`).",
			"#newSession": "Deletes the old file for /delete (`dropSession`) and starts the new journal (`newSession`).",
			"#fork": "Forks the session into a new file (`fork`).",
			rollBackMove: "Puts a move back for the caller that made it (`rollbackMove`): the leaf-move census lists it.",
			dropActiveSession: "Deletes the open file for /delete (`dropSession`): the file-move census lists it.",
			"#applyRewind": "Branches to the rewind checkpoint with its summary (`branchWithSummary`).",
			"#appendRetainedMessage": "Appends a sibling result that a rewind keeps (`appendEntryCopies`).",
			"#switchSession": "Opens the target session file (`setSessionFile`).",
			"#branchIntoNewSession": "Starts the branch's new journal (`newSession`, `createBranchedSession`).",
			"#branchFromBtw": "Branches the /btw exchange into a new session (`createBranchedSession`).",
			"#navigateTreeInScope":
				"Moves the leaf to the tree node chosen (`appendMessageToBranch`, `branchWithSummary`, `resetLeaf`, " +
				"`branch`).",
			moveSession:
				"Moves the session's journal to the new directory (`moveTo`), and back when the move fails " +
				"(`rollbackMove`).",
			"#moveLeaf":
				"Moves the leaf to the node a navigation or a rewind chose, or back to where it was (`resetLeaf`, " +
				"`branch`).",
			"#releaseRetainedSessionMemory":
				"Clears the transcript the manager holds in memory once dispose flushed it, and seals the writer " +
				"(`releaseRetainedEntries`).",
		},
		"#jobEnder": {
			asyncJobManager:
				"The getter serves the callers outside the class that end a job (the job tool's cancel); HANDOFFS lists " +
				"its return.",
			cancelAsyncJob: "Cancels one job the session owns (`cancelOwnedAsyncJob`).",
			"#cancelOwnAsyncJobs": "Cancels and retires the jobs the session owns when its conversation ends.",
			"#retireOwnAsyncWork": "Retires the registrations a conversation left.",
		},
		"#ownedAsyncJobManager": {
			"#disposeOwnedAsyncJobs": "Stops and disposes the job manager the session made and owns.",
		},
	},
	RecoveryJournal: {
		"#leafWriter": {
			branchEnd: "Reads where the stored branch ends, the place each row is checked against (`storedLastMessage`).",
			appendTurnAt:
				"Appends a failed turn in its own place: moves the leaf back before the rows stored since and copies them " +
				"after it (`getLoadedBranch`, `appendEntryCopies`).",
			appendMessage:
				"Appends a hidden reminder or a restored failed turn at the decision's place (`appendMessage`).",
			appendEntryCopies: "Appends a restored turn's entry, copied, at the decision's place (`appendEntryCopies`).",
			appendCustomMessage: "Appends a retry's hidden redirect at the decision's place (`appendCustomMessage`).",
			appendCustomMessageEntry: "Appends a continue reminder at the decision's place (`appendCustomMessageEntry`).",
			appendMark: "Appends a mark that names its entry by id (`appendCustomEntry`).",
			moveLeaf:
				"Moves the leaf back over rows a decision takes out, copying back the rows stored after its place " +
				"(`getLoadedBranch`, `appendEntryCopies`).",
			"#moveLeaf": "Moves the leaf inside the bash runner's branch transition (`resetLeaf`, `branch`).",
			discardTurn:
				"Takes a turn out of the stored branch and keeps the rows after it (`discardEntryDurably`, " +
				"`appendEntryCopies`).",
			patch:
				"Writes the stamps on stored entries and reads whether the store latched a failure doing it " +
				"(`patchEntries`, `getPersistenceFailure`).",
			judgmentUsage: "Records a judge's usage on the branch it began on (`journalJudgmentUsage`).",
		},
	},
};

/**
 * The handoffs of a full type to a named callee: per class and member, the field, the callee (a function's name, or
 * `new <Class>`) and the argument's slot, with why the callee needs the writer. `return` is the member's own return of
 * the field (the getter that serves the callers outside the class).
 */
const HANDOFFS = {
	AgentSession: [
		{
			member: "constructor",
			field: "#journal",
			callee: "new TurnRecovery",
			slot: 2,
			why:
				"TurnRecovery moves the leaf for the turns it recovers: it hands the manager to its RecoveryJournal, " +
				"which holds it as `#leafWriter`.",
		},
		{
			member: "#doDispose",
			field: "#journal",
			callee: "cleanupEmptyMoveSession",
			slot: 0,
			why: "It deletes the empty session file a move left (`dropSession`).",
		},
		{
			member: "cancelAsyncJob",
			field: "#jobEnder",
			callee: "cancelOwnedAsyncJob",
			slot: 0,
			why: "It cancels the job when the session owns it.",
		},
		{
			member: "asyncJobManager",
			field: "#jobEnder",
			callee: "return",
			why: "The getter serves the callers outside the class that end a job (the job tool's cancel).",
		},
	],
	RecoveryJournal: [
		{
			member: "branchEnd",
			field: "#leafWriter",
			callee: "storedLastMessage",
			slot: 0,
			why: "It reads the branch's last message (`readReducer`, `getBranch`), and writes nothing.",
		},
		{
			member: "judgmentUsage",
			field: "#leafWriter",
			callee: "journalJudgmentUsage",
			slot: 0,
			why: "It appends the judge's usage row (`appendModelUsage`), which moves no leaf and records no turn.",
		},
	],
};

/**
 * The calls whose callback may read a writer field: per class and member, the callee as written
 * (`this.#bash.withBranchTransition`) and the count of such callbacks there, with why the callback runs inside the
 * member.
 */
const CALLBACK_SITES = {
	AgentSession: {
		"#applyRewind": {
			"this.#bash.withBranchTransition": {
				count: 1,
				why: "It runs the callback at once, inside its branch transition, and keeps no reference to it.",
			},
		},
		"#newSession": {
			"steps.wait": {
				count: 1,
				why: "TransitionSteps.wait runs the step at once and awaits it, and keeps no reference to it.",
			},
		},
		"#fork": {
			"this.#collectingBindingFailures": {
				count: 1,
				why: "It runs the move at once and awaits it, and keeps no reference to it.",
			},
		},
		moveSession: {
			"this.#collectingBindingFailures": {
				count: 2,
				why: "It runs the move, or its rollback, at once and awaits it, and keeps no reference to it.",
			},
		},
		"#navigateTreeInScope": {
			"steps.run": {
				count: 1,
				why: "TransitionSteps.run runs the step at once, and keeps no reference to it.",
			},
		},
	},
	RecoveryJournal: {
		...Object.fromEntries(
			["appendTurnAt", "appendMessage", "appendEntryCopies", "appendCustomMessage", "appendCustomMessageEntry"].map(
				member => [
					member,
					{
						"this.#row": {
							count: 1,
							why: "`#row` runs the append at once, between its guard's check and the move of the place, and keeps no reference to it.",
						},
					},
				],
			),
		),
		"#moveLeaf": {
			"this.#host.withBashBranchTransition": {
				count: 1,
				why: "The host runs the callback at once, inside the bash runner's branch transition, and keeps no reference to it.",
			},
		},
	},
};

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Whether a read is a test: a condition, a negation, a comparison, or the left side of `&&`. */
function isTest(node) {
	const { parent, child } = valueParent(node);
	if (!parent) return false;
	switch (parent.type) {
		case "UnaryExpression":
			return parent.operator === "!";
		case "BinaryExpression":
			return ["===", "!==", "==", "!="].includes(parent.operator);
		case "LogicalExpression":
			return (parent.operator === "&&" && parent.left === child) || isTest(parent);
		case "IfStatement":
		case "WhileStatement":
		case "DoWhileStatement":
		case "ForStatement":
		case "ConditionalExpression":
			return parent.test === child;
		default:
			return false;
	}
}

/** Whether a read is the object of a call: `this.#field.name(…)`, `this.#field?.name(…)`, `this.#field!.name(…)`. */
function isCallObject(node) {
	const { parent, child } = valueParent(node);
	if (parent?.type !== "MemberExpression" || parent.object !== child) return false;
	if (parent.computed && !(parent.property.type === "Literal" && typeof parent.property.value === "string")) {
		return false;
	}
	const call = valueParent(parent);
	return call.parent?.type === "CallExpression" && call.parent.callee === call.child;
}

/** The handoff a read makes: `{ callee, slot }` for an argument, `{ callee: "return" }`, else undefined. */
function handoffOf(node) {
	const { parent, child } = valueParent(node);
	if (parent?.type === "ReturnStatement") return { callee: "return" };
	if (parent?.type !== "CallExpression" && parent?.type !== "NewExpression") return undefined;
	const slot = parent.arguments.indexOf(child);
	if (slot < 0) return undefined;
	const callee = bare(parent.callee);
	if (callee?.type !== "Identifier") return undefined;
	return { callee: parent.type === "NewExpression" ? `new ${callee.name}` : callee.name, slot };
}

/** The member element a function is the value of (`#m() {…}`, `#m = () => {…}`), else undefined. */
function ownElement(fn) {
	const parent = fn.parent;
	return parent && (parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") && parent.value === fn
		? parent
		: undefined;
}

/** The call a callback is written directly as an argument of, or undefined. */
function callbackCall(fn) {
	if (fn.type === "FunctionDeclaration") return undefined;
	const { parent, child } = valueParent(fn);
	return parent?.type === "CallExpression" && parent.arguments.includes(child) ? parent : undefined;
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"The private fields that hold a full type beside a view are read only in listed members, as the object " +
				"of a call, a test or a listed handoff.",
		},
		messages: {
			noClass:
				"No class {{className}} in this file: omp/writer-field-reads cannot read its writer fields. Point the " +
				"rule at the class that holds them.",
			unlisted:
				"`{{field}}` is read in {{where}}, which WRITER_READS does not list for it. The field holds the full " +
				"type, whose writers the view leaves out: read the view here, or add the member to WRITER_READS in " +
				`${RULE_FILE} with why it needs the writer.`,
			form:
				"`{{field}}` is read here other than as the object of a call, a test or a listed handoff: an alias, an " +
				"argument, a return, a spread, a cast or a member taken without its call hands the full type on where " +
				"no rule reads it. Call the member on the field directly, or list the handoff in HANDOFFS in " +
				`${RULE_FILE} with why the callee needs the writer.`,
			escapes:
				"`{{field}}` is read in a function nested in {{where}} that is not a callback written directly as an " +
				"argument of a call CALLBACK_SITES lists: a writer callback that is assigned, stored, returned or spread " +
				"carries the writer out of the member. Read the field in the member itself, or list the call in " +
				`CALLBACK_SITES in ${RULE_FILE} with why its callback runs inside the member.`,
			moreCallbacks:
				"{{where}} passes a callback that reads a writer field to `{{callee}}` beyond the {{expected}} " +
				`CALLBACK_SITES counts there in ${RULE_FILE}. Count it with why, or read the field in the member.`,
			staleRead:
				"WRITER_READS lists {{where}} for `{{field}}`, which it no longer reads. Remove it from " + `${RULE_FILE}.`,
			staleHandoff:
				"HANDOFFS lists {{where}} handing `{{field}}` to {{callee}}, which it no longer does. Remove it from " +
				`${RULE_FILE}.`,
			staleCallbacks:
				"CALLBACK_SITES counts {{expected}} callback(s) reading a writer field passed to `{{callee}}` in " +
				`{{where}}, which holds {{found}}. Update ${RULE_FILE}.`,
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		const classNames = writerClassesOf(file);
		if (classNames.length === 0) return {};
		const fields = writerFieldsOf(file);
		const tracker = classMemberTracker(classNames);
		/** Each read, with the class and member it is in and the functions around it. */
		const reads = [];
		const functions = [];
		const current = () => {
			for (const className of classNames) {
				const member = tracker.current(className);
				if (member) return { className, member };
			}
			return undefined;
		};
		const enter = node => {
			functions.push(node);
		};
		const leave = () => {
			functions.pop();
		};
		return mergeVisitors(tracker.visitors, {
			FunctionDeclaration: enter,
			"FunctionDeclaration:exit": leave,
			FunctionExpression: enter,
			"FunctionExpression:exit": leave,
			ArrowFunctionExpression: enter,
			"ArrowFunctionExpression:exit": leave,
			MemberExpression(node) {
				const field = privateName(node);
				if (field === undefined || !fields.has(field) || isAssigned(node)) return;
				reads.push({ node, field, at: current(), functions: [...functions] });
			},
			"Program:exit"() {
				for (const className of classNames) {
					if (!tracker.found(className))
						context.report({ loc: FIRST_LINE, messageId: "noClass", data: { className } });
				}
				const used = new Set();
				const handed = new Set();
				const callbacks = new Map();
				for (const { node, field, at, functions: around } of reads) {
					const where = at ? `${at.className}.${at.member.key}` : "code outside the class's members";
					const listed = at ? WRITER_READS[at.className]?.[field] : undefined;
					if (!at || !listed || !Object.hasOwn(listed, at.member.key)) {
						context.report({ node, messageId: "unlisted", data: { field, where } });
						continue;
					}
					used.add(`${where} ${field}`);
					// The functions between the read and the member: each must be a callback of a listed call.
					const body = at.member.node.parent;
					const nested = around.filter(
						fn => ownElement(fn)?.parent !== body && startOf(at.member.node) <= startOf(fn),
					);
					let escapes = false;
					for (const fn of nested) {
						const call = callbackCall(fn);
						const callee = call ? calleePath(call.callee) : undefined;
						const sites = CALLBACK_SITES[at.className]?.[at.member.key] ?? {};
						if (callee === undefined || !Object.hasOwn(sites, callee)) {
							escapes = true;
							break;
						}
						const key = `${where}\u0000${callee}`;
						if (!callbacks.has(key)) callbacks.set(key, { where, callee, calls: new Set() });
						callbacks.get(key).calls.add(call);
					}
					if (escapes) {
						context.report({ node, messageId: "escapes", data: { field, where } });
						continue;
					}
					if (isCallObject(node) || isTest(node)) continue;
					const handoff = handoffOf(node);
					const entry = handoff
						? (HANDOFFS[at.className] ?? []).find(
								candidate =>
									candidate.member === at.member.key &&
									candidate.field === field &&
									candidate.callee === handoff.callee &&
									(handoff.callee === "return" || candidate.slot === handoff.slot),
							)
						: undefined;
					if (entry) handed.add(entry);
					else context.report({ node, messageId: "form", data: { field } });
				}
				for (const [className, byField] of Object.entries(WRITER_READS)) {
					if (!classNames.includes(className) || !tracker.found(className)) continue;
					const records = tracker.members(className);
					for (const [field, members] of Object.entries(byField)) {
						for (const member of Object.keys(members)) {
							const where = `${className}.${member}`;
							if (used.has(`${where} ${field}`)) continue;
							const record = records.get(member);
							const at = record?.node.key ?? record?.node ?? tracker.classNode(className).id;
							context.report({ node: at, messageId: "staleRead", data: { where, field } });
						}
					}
					for (const entry of HANDOFFS[className] ?? []) {
						if (handed.has(entry)) continue;
						const where = `${className}.${entry.member}`;
						const record = records.get(entry.member);
						const at = record?.node.key ?? record?.node ?? tracker.classNode(className).id;
						const callee = entry.callee === "return" ? "its return" : `\`${entry.callee}\` slot ${entry.slot}`;
						context.report({ node: at, messageId: "staleHandoff", data: { where, field: entry.field, callee } });
					}
					for (const [member, sites] of Object.entries(CALLBACK_SITES[className] ?? {})) {
						const where = `${className}.${member}`;
						for (const [callee, site] of Object.entries(sites)) {
							const calls = [...(callbacks.get(`${where}\u0000${callee}`)?.calls ?? [])].sort(
								(a, b) => startOf(a) - startOf(b),
							);
							for (const call of calls.slice(site.count)) {
								context.report({
									node: call,
									messageId: "moreCallbacks",
									data: { where, callee, expected: site.count },
								});
							}
							if (calls.length < site.count) {
								const record = records.get(member);
								const at = record?.node.key ?? record?.node ?? tracker.classNode(className).id;
								context.report({
									node: at,
									messageId: "staleCallbacks",
									data: { where, callee, expected: site.count, found: calls.length },
								});
							}
						}
					}
				}
			},
		});
	},
};
