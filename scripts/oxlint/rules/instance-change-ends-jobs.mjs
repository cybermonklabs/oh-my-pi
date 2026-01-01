// omp/instance-change-ends-jobs: in `AgentSession` (packages/coding-agent/src/session/agent-session.ts), a transition
// that ends the owner's jobs gives the session a new instance, and one that gives it a new instance ends the owner's
// jobs; and the full job and session managers reach the file only through the fields that hold them.
//
// AgentSession holds its job manager as `#asyncJobManager`, typed `AsyncJobManagerView` (the job manager without the
// members that end jobs), so `check:types` stops a job ending through it. The same manager, full, is `#jobEnder`, and
// the manager the session owns is `#ownedAsyncJobManager`; omp/writer-field-reads lets a listed member read these
// only as the object of a call, a test or a listed handoff. So the rule reads syntax, not types:
// - A member that ends the owner's jobs ends what its conversation asked for, so it is another conversation: it also
//   calls `this.#beginInstanceChange()`, or is listed in ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION with why no
//   conversation goes on as this one. A session that kept its instance would lose the report its conversation still
//   waits for. A member ends the owner's jobs when it calls (or takes, as `this.#cancelOwnAsyncJobs.bind(this)`) one
//   of OWNER_JOB_ENDERS, or calls (or takes, or destructures) a job-ending member (JOB_ENDING) on a job writer field
//   (`this.#jobEnder?.cancelAll({ ownerId })`, `this.#ownedAsyncJobManager.dispose()`).
// - A member that calls `this.#beginInstanceChange()` also ends the owner's jobs: a task job a session registers with
//   no conversation bound is owned by the session's agent id, and stays with its conversation only because each
//   instance change ends that owner's jobs with their pending deliveries.
// - The members of OWNER_JOB_ENDERS call the job manager directly and are read through their callers. A listed
//   member that no longer ends the jobs, or now begins an instance change, is reported too.
// - The full managers reach the file through the fields only. The keys `sessionManager`, `asyncJobManager` and
//   `ownedAsyncJobManager`, read or destructured off any object other than `this`, are reported: the session's config
//   holds them full, and so does another session's `asyncJobManager` getter. The constructor reads them off its config
//   only as the whole right side of an assignment to a field that holds them (`this.#journal = config.sessionManager`,
//   or a `??` of such keys, `this.#jobEnder = config.asyncJobManager ?? config.ownedAsyncJobManager`), and
//   OFF_THIS_READS lists any other read with why. `this.asyncJobManager` (the getter, which returns the full manager
//   for the callers outside the class) is reported outside the getter, and so is a value reference to the class
//   `AsyncJobManager` (its process-wide `instance()`) outside the members of PROCESS_MANAGER_MEMBERS.
//
// What it cannot see: a job ending called by a computed name or by reflection; jobs ended by a helper of another file
// that a listed handoff gives the full manager (`cancelOwnedAsyncJob`, which cancels one job the user named); and a
// full manager that reaches the file through another key or another file's function (omp/session-manager-census
// counts the session manager's holders).
import {
	callsOwnPrivate,
	classMemberTracker,
	keyName,
	memberName,
	mergeVisitors,
	unwrap,
} from "../lib/class-members.mjs";
import {
	enclosingMember,
	FIRST_LINE,
	identifierUse,
	isAssigned,
	memberKey,
	ownField,
	patternKey,
	SESSION_FILE,
	valueParent,
} from "../lib/writer-views.mjs";
import { repoPath } from "../repo-path.mjs";

const RULE_FILE = "scripts/oxlint/rules/instance-change-ends-jobs.mjs";

/** The AgentSession members that end the owner's jobs and keep the instance, with why. */
const ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION = {
	"#disposeOwnedAsyncJobs": "disposal ends the session itself: no conversation goes on in it",
};

/** The AgentSession members that end the owner's jobs on the job manager, read through each member that calls them. */
const OWNER_JOB_ENDERS = {
	"#cancelOwnAsyncJobs": "cancels the owner's jobs (`cancelAll({ ownerId })`) and drops their deliveries",
	"#retireOwnAsyncWork": "retires the owner's registrations of the conversation left (`retireRegistrations`)",
};

/** The job manager's members that end jobs: `JobEnding` (async/job-manager.ts), and the owned manager's `dispose`. */
const JOB_ENDING = new Set(["cancel", "cancelAll", "cancelAndReapOwnerJobs", "retireRegistrations", "dispose"]);

/** The fields that hold the full job manager. */
const JOB_FIELDS = new Set(["#jobEnder", "#ownedAsyncJobManager"]);

/** The keys that hold a full manager on the session's config, and the getter's key. */
const FULL_KEYS = new Set(["sessionManager", "asyncJobManager", "ownedAsyncJobManager"]);

/** The fields the constructor fills from its config's full managers. */
const CONFIG_TARGETS = new Set([
	"sessionManager",
	"#journal",
	"#jobEnder",
	"#asyncJobManager",
	"#ownedAsyncJobManager",
]);

/** The getter that returns the full job manager to the callers outside the class. */
const JOB_GETTER = "asyncJobManager";

/** The members that read the class `AsyncJobManager` as a value (its process-wide instance), with why. */
const PROCESS_MANAGER_MEMBERS = {
	"AgentSession.#disposeOwnedAsyncJobs":
		"clears the process-wide instance when it is the manager the session owns and disposes",
};

/**
 * The reads of a full key off an object other than `this`, per member of the file (`Class.member`, or a function's
 * name): the read as written, how many, and why it reads no full manager.
 */
const OFF_THIS_READS = {};

/** `this.#<name>` (or `this.<name>` for a TypeScript `private <name>`), any of `names`. */
function ownPrivate(node, names) {
	const member = unwrap(node);
	if (member?.type !== "MemberExpression" || unwrap(member.object)?.type !== "ThisExpression") return false;
	const name = memberName(member);
	return name?.startsWith("#") === true && Object.hasOwn(names, name);
}

/** Whether `node` (a key read off `object`) is the constructor's form: the whole right side of a field's assignment. */
function isConfigInitializer(node) {
	let top = node;
	for (;;) {
		const { parent, child } = valueParent(top);
		if (parent?.type === "LogicalExpression" && parent.operator === "??") {
			top = parent;
			continue;
		}
		if (parent?.type !== "AssignmentExpression" || parent.operator !== "=" || parent.right !== child) return false;
		const target = unwrap(parent.left);
		if (target?.type !== "MemberExpression" || unwrap(target.object)?.type !== "ThisExpression") return false;
		if (!CONFIG_TARGETS.has(memberKey(target))) return false;
		break;
	}
	// Every operand of the `??` chain is a full key read.
	const operands = [];
	const collect = expression => {
		const bare = unwrap(expression);
		if (bare?.type === "LogicalExpression" && bare.operator === "??") {
			collect(bare.left);
			collect(bare.right);
		} else operands.push(bare);
	};
	collect(top);
	return operands.every(operand => operand?.type === "MemberExpression" && FULL_KEYS.has(memberKey(operand)));
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"In AgentSession, a transition that ends the owner's jobs gives the session a new instance, and one " +
				"that gives it a new instance ends the owner's jobs; the full managers reach the file only through their " +
				"fields.",
		},
		messages: {
			noSessionClass:
				"No class AgentSession in this file: omp/instance-change-ends-jobs cannot read the session's " +
				"transitions. Point the rule at the class that holds them.",
			endsWithoutChange:
				"AgentSession.{{member}} cancels or retires the owner's jobs but gives the session no new instance. " +
				"Call this.#beginInstanceChange() in it, or add it to ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION in " +
				`${RULE_FILE} with why no conversation goes on as this one.`,
			changeWithoutEnd:
				"AgentSession.{{member}} gives the session a new instance but leaves the owner's jobs running: their " +
				"results would reach the new conversation. Cancel or retire them in it " +
				"(this.#cancelOwnAsyncJobs or this.#retireOwnAsyncWork).",
			outside:
				"`.{{name}}` on a job writer field outside AgentSession's members, where this rule reads no transition. " +
				"End the jobs in an AgentSession member (this.#cancelOwnAsyncJobs or this.#retireOwnAsyncWork).",
			staleKeep:
				"ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION lists AgentSession.{{member}}, which {{why}}. " +
				`Remove it from ${RULE_FILE}.`,
			staleEnder:
				"OWNER_JOB_ENDERS lists AgentSession.{{member}}, which {{why}}. Update the list in " +
				`${RULE_FILE}: a member that ends no job on the job manager is not read through its callers.`,
			fullKey:
				"`{{read}}` reads `{{key}}` off an object other than `this` in {{member}}: the session's config, and " +
				"another session's `asyncJobManager` getter, hold the full manager, whose writers the views leave out. " +
				"Read the view (`this.sessionManager`), or, in the constructor, assign the key whole to the field that " +
				`holds it; else add the read to OFF_THIS_READS in ${RULE_FILE} with why it reads no full manager.`,
			jobGetter:
				"`{{read}}` reads the getter that returns the full job manager, in {{member}}: inside the class, read " +
				"the view `this.#asyncJobManager`, or end jobs through `this.#jobEnder` in a listed member.",
			processManager:
				"`AsyncJobManager` is read as a value in {{member}}: its process-wide `instance()` is the full job " +
				"manager. Use the session's own fields, or add the member to PROCESS_MANAGER_MEMBERS in " +
				`${RULE_FILE} with why.`,
			moreOffThis:
				"`{{read}}` in {{member}} is a read beyond the {{expected}} OFF_THIS_READS counts there in " +
				`${RULE_FILE}. Count it with why it reads no full manager, or read the view.`,
			staleOffThis:
				"OFF_THIS_READS counts {{expected}} read(s) `{{read}}` in {{member}}, which holds {{found}}. Update " +
				`${RULE_FILE}.`,
			staleProcessManager:
				"PROCESS_MANAGER_MEMBERS lists {{member}}, which no longer reads `AsyncJobManager` as a value. Remove it " +
				`from ${RULE_FILE}.`,
		},
		schema: [],
	},
	create(context) {
		if (repoPath(context) !== SESSION_FILE) return {};
		const text = node => context.sourceCode?.getText?.(node) ?? node.type;
		const tracker = classMemberTracker(["AgentSession"]);
		/** Each job-ending member called or taken on a job writer field, with the AgentSession member it is in. */
		const direct = [];
		/** The member expressions that are a call's callee, so a member read anywhere else is a member taken. */
		const callees = new Set();
		/** The reads of a full key off another object, by member and text. */
		const offThis = new Map();
		const processManagerMembers = new Set();
		const consider = (node, member) => {
			if (member && ownPrivate(node, OWNER_JOB_ENDERS)) member.facts.ends = true;
			const name = node.type === "MemberExpression" ? keyName(node.property, node.computed) : undefined;
			if (name !== undefined && JOB_ENDING.has(name) && ownField(node.object, JOB_FIELDS) !== undefined) {
				direct.push({ node, name, member });
			}
		};
		const fullKeyRead = (node, key, object, read) => {
			const member = enclosingMember(node);
			const own = unwrap(object)?.type === "ThisExpression";
			if (own) {
				if (key === JOB_GETTER && member !== `AgentSession.${JOB_GETTER}`) {
					context.report({ node, messageId: "jobGetter", data: { read, member } });
				}
				return;
			}
			if (member === "AgentSession.constructor" && node.type === "MemberExpression" && isConfigInitializer(node)) {
				return;
			}
			const id = `${member}\u0000${read}`;
			if (!offThis.has(id)) offThis.set(id, { member, read, nodes: [] });
			offThis.get(id).nodes.push(node);
		};
		return mergeVisitors(tracker.visitors, {
			CallExpression(node) {
				const member = tracker.current("AgentSession");
				if (member && callsOwnPrivate(node, "beginInstanceChange")) member.facts.begins = true;
				const callee = unwrap(node.callee);
				if (callee?.type !== "MemberExpression") return;
				callees.add(callee);
				consider(callee, member);
			},
			MemberExpression(node) {
				if (!callees.has(node)) consider(node, tracker.current("AgentSession"));
				const key = memberKey(node);
				if (key !== undefined && FULL_KEYS.has(key) && !isAssigned(node)) {
					fullKeyRead(node, key, node.object, text(node));
				}
			},
			ObjectPattern(node) {
				const declarator =
					node.parent?.type === "VariableDeclarator" && node.parent.id === node ? node.parent : undefined;
				const assigned =
					node.parent?.type === "AssignmentExpression" && node.parent.left === node ? node.parent : undefined;
				const receiver = declarator?.init ?? assigned?.right;
				const member = tracker.current("AgentSession");
				for (const property of node.properties) {
					const key = patternKey(property);
					if (key === undefined) continue;
					// `const { cancelAll } = this.#jobEnder` takes the member off the field, as a read of it does.
					if (receiver && JOB_ENDING.has(key) && ownField(receiver, JOB_FIELDS) !== undefined) {
						direct.push({ node: property, name: key, member });
					}
					if (FULL_KEYS.has(key)) {
						const source = receiver ? text(receiver) : "a parameter";
						fullKeyRead(property, key, receiver, `{ ${key} } = ${source}`);
					}
				}
			},
			Identifier(node) {
				if (node.name !== "AsyncJobManager" || identifierUse(node) !== "value") return;
				const member = enclosingMember(node);
				if (Object.hasOwn(PROCESS_MANAGER_MEMBERS, member)) processManagerMembers.add(member);
				else context.report({ node, messageId: "processManager", data: { member } });
			},
			"Program:exit"() {
				if (!tracker.found("AgentSession")) {
					context.report({ loc: FIRST_LINE, messageId: "noSessionClass" });
					return;
				}
				for (const { node, name, member } of direct) {
					// Outside AgentSession's members no transition is read.
					if (member) member.facts.direct = true;
					else context.report({ node, messageId: "outside", data: { name } });
				}
				const records = tracker.members("AgentSession");
				for (const record of records.values()) {
					const at = record.node.key ?? record.node;
					const ends = record.facts.ends || record.facts.direct;
					const listed =
						Object.hasOwn(ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION, record.key) ||
						Object.hasOwn(OWNER_JOB_ENDERS, record.key);
					if (ends && !record.facts.begins && !listed) {
						context.report({ node: at, messageId: "endsWithoutChange", data: { member: record.key } });
					}
					if (record.facts.begins && !ends) {
						context.report({ node: at, messageId: "changeWithoutEnd", data: { member: record.key } });
					}
				}
				const classId = tracker.classNode("AgentSession").id;
				for (const key of Object.keys(ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION)) {
					const record = records.get(key);
					const why = !record
						? "is no member of the class"
						: !record.facts.ends && !record.facts.direct
							? "no longer ends the owner's jobs"
							: record.facts.begins
								? "now gives the session a new instance"
								: undefined;
					if (why === undefined) continue;
					context.report({
						node: record?.node.key ?? classId,
						messageId: "staleKeep",
						data: { member: key, why },
					});
				}
				for (const key of Object.keys(OWNER_JOB_ENDERS)) {
					const record = records.get(key);
					const why = !record
						? "is no member of the class"
						: !record.facts.direct
							? "no longer ends a job on the job manager"
							: record.facts.begins
								? "now gives the session a new instance itself"
								: undefined;
					if (why === undefined) continue;
					context.report({
						node: record?.node.key ?? classId,
						messageId: "staleEnder",
						data: { member: key, why },
					});
				}
				for (const { member, read, nodes } of offThis.values()) {
					const expected = OFF_THIS_READS[member]?.[read]?.count ?? 0;
					for (const node of nodes.slice(expected)) {
						const key = node.type === "Property" ? patternKey(node) : memberKey(node);
						if (expected === 0) {
							context.report({ node, messageId: "fullKey", data: { read, key, member } });
						} else context.report({ node, messageId: "moreOffThis", data: { read, member, expected } });
					}
				}
				for (const [member, reads] of Object.entries(OFF_THIS_READS)) {
					for (const [read, entry] of Object.entries(reads)) {
						const found = offThis.get(`${member}\u0000${read}`)?.nodes.length ?? 0;
						if (found < entry.count) {
							context.report({
								loc: FIRST_LINE,
								messageId: "staleOffThis",
								data: { member, read, expected: entry.count, found },
							});
						}
					}
				}
				for (const member of Object.keys(PROCESS_MANAGER_MEMBERS)) {
					if (!processManagerMembers.has(member)) {
						context.report({ loc: FIRST_LINE, messageId: "staleProcessManager", data: { member } });
					}
				}
			},
		});
	},
};
