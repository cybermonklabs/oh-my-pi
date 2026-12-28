// omp/instance-change-ends-jobs: in `AgentSession` (packages/coding-agent/src/session/agent-session.ts), a transition
// that ends the owner's jobs gives the session a new instance, and one that gives it a new instance ends the owner's
// jobs.
//
// - A member that ends the owner's jobs ends what its conversation asked for, so it is another conversation: it also
//   calls `this.#beginInstanceChange()`, or is listed in ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION with why no
//   conversation goes on as this one. A session that kept its instance would lose the report its conversation still
//   waits for. A member ends the owner's jobs when it calls (or takes, as `this.#cancelOwnAsyncJobs.bind(this)` or
//   `const { cancelAll } = manager`) one
//   of OWNER_JOB_ENDERS, or calls (or takes) a job-ending member (JOB_ENDING) on a receiver that holds a job manager
//   (scripts/oxlint/lib/receivers.mjs: a name ending in `JobManager`/`jobManager`, a name or property declared with a
//   type that names `AsyncJobManager` or `AsyncJobManagerApi` anywhere, as `Pick<AsyncJobManagerApi, "cancelAll">` or
//   an alias of the file, or one given such an expression, as `const manager = this.#asyncJobManager`), so
//   `this.#asyncJobManager?.cancelAll({ ownerId })` counts. A job-ending member on a receiver whose type the file
//   cannot read (a type of another file, `typeof`, `import(…)`, `any`) is reported, unless NOT_JOB_MANAGERS lists the
//   type with why it is no job manager.
// - Outside AgentSession's members (a function of the file the members call), a job-ending member on a job manager is
//   reported: the rule reads transitions only in the members.
// - A member that calls `this.#beginInstanceChange()` also ends the owner's jobs: a task job a session registers with
//   no conversation bound is owned by the session's agent id, and stays with its conversation only because each
//   instance change ends that owner's jobs with their pending deliveries.
// The members of OWNER_JOB_ENDERS call the job manager directly and are read through their callers. A listed member
// that no longer ends the jobs, or now begins an instance change, is reported too.
//
// What it cannot see: a job manager the file reaches only through an untyped call result of another file's
// function (a function of this file reads as what it returns), an untyped callback
// parameter, a collection, or a type that matches its shape and names no type (lib/receivers.mjs names those); a
// job-ending member called by a computed name; and jobs ended on the session's behalf by a helper of another file that
// a member hands the job manager to.
import { callsOwnPrivate, classMemberTracker, keyName, mergeVisitors, unwrap } from "../lib/class-members.mjs";
import { receiverTracker } from "../lib/receivers.mjs";
import { repoPath } from "../repo-path.mjs";

const SESSION_FILE = "packages/coding-agent/src/session/agent-session.ts";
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

/** The job manager's members that end jobs. */
const JOB_ENDING = new Set(["cancel", "cancelAll", "cancelAndReapOwnerJobs", "retireRegistrations", "dispose"]);

const JOB_MANAGER_RECEIVER = /[jJ]obManager$/;

/**
 * The types of other files whose job-ending names (`cancel`, `dispose`, …) this file calls or reads and that are no
 * job manager, each with why: a receiver of a type the file cannot show is otherwise read as a job manager may be.
 */
const NOT_JOB_MANAGERS = {
	CacheWarmer: "the prompt cache warmer (session/cache-warmer.ts): `cancel` stops its warm-up request",
	HindsightSessionState: "the session's Hindsight state (hindsight/state.ts): `dispose` ends its memory queue",
	SessionStopEventResult: "an extension's `session_stop` result (extensibility/shared-events.ts): `cancel` is a flag",
	BashResult:
		"a shell command's result (exec/bash-executor.ts); agent-session.ts reads `cancel` off another `result` of " +
		"the same name",
	PythonResult:
		"a Python cell's result (eval/py/executor.ts); agent-session.ts reads `cancel` off another `result` of the " +
		"same name",
	SessionBeforeSwitchResult:
		"an extension's `session_before_switch` result (extensibility/shared-events.ts): `cancel` is a flag",
	SessionBeforeBranchResult:
		"an extension's `session_before_branch` result (extensibility/shared-events.ts): `cancel` is a flag",
	SessionBeforeTreeResult:
		"an extension's `session_before_tree` result (extensibility/shared-events.ts): `cancel` is a flag",
};

/** `this.#<name>`, any of `names`. */
function ownPrivate(node, names) {
	const member = unwrap(node);
	return (
		member?.type === "MemberExpression" &&
		unwrap(member.object)?.type === "ThisExpression" &&
		member.property.type === "PrivateIdentifier" &&
		Object.hasOwn(names, `#${member.property.name}`)
	);
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"In AgentSession, a transition that ends the owner's jobs gives the session a new instance, and one " +
				"that gives it a new instance ends the owner's jobs.",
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
				"`.{{name}}` on the job manager outside AgentSession's members, where this rule reads no transition: " +
				"a member that calls this code would end the owner's jobs unread. End the jobs in an AgentSession member " +
				"(this.#cancelOwnAsyncJobs or this.#retireOwnAsyncWork).",
			unresolved:
				"A job-ending member called on a receiver whose type this rule cannot read (`{{type}}`: a type of " +
				"another file, `typeof`, `import(…)` or `any`): it may be the job manager, so the member may end the " +
				"owner's jobs. Declare the receiver with a type this file shows (`AsyncJobManager`, " +
				"`AsyncJobManagerApi`, or one of the file that names it), or as the class it is.",
			staleKeep:
				"ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION lists AgentSession.{{member}}, which {{why}}. " +
				`Remove it from ${RULE_FILE}.`,
			staleEnder:
				"OWNER_JOB_ENDERS lists AgentSession.{{member}}, which {{why}}. Update the list in " +
				`${RULE_FILE}: a member that ends no job on the job manager is not read through its callers.`,
		},
		schema: [],
	},
	create(context) {
		if (repoPath(context) !== SESSION_FILE) return {};
		const tracker = classMemberTracker(["AgentSession"]);
		const jobManagers = receiverTracker({
			types: ["AsyncJobManager", "AsyncJobManagerApi"],
			names: JOB_MANAGER_RECEIVER,
			others: NOT_JOB_MANAGERS,
		});
		const text = node => context.sourceCode?.getText?.(node) ?? node.type;
		/** Each job-ending member called or taken in an AgentSession member, with its receiver. */
		const direct = [];
		/** The member expressions that are a call's callee, so a member read anywhere else is a member taken. */
		const callees = new Set();
		const consider = (node, member) => {
			if (member && ownPrivate(node, OWNER_JOB_ENDERS)) member.facts.ends = true;
			const name = node.type === "MemberExpression" ? keyName(node.property, node.computed) : undefined;
			if (name !== undefined && JOB_ENDING.has(name)) direct.push({ node, name, member, receiver: node.object });
		};
		return mergeVisitors(tracker.visitors, jobManagers.visitors, {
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
			},
			ObjectPattern(node) {
				// `const { cancelAll } = manager` takes the member off its receiver, as `manager.cancelAll` read does.
				const declarator =
					node.parent?.type === "VariableDeclarator" && node.parent.id === node ? node.parent : undefined;
				const assigned =
					node.parent?.type === "AssignmentExpression" && node.parent.left === node ? node.parent : undefined;
				const receiver = declarator?.init ?? assigned?.right;
				if (!receiver) return;
				const member = tracker.current("AgentSession");
				for (const property of node.properties) {
					if (property.type !== "Property") continue;
					const name = keyName(property.key, property.computed);
					if (name !== undefined && JOB_ENDING.has(name)) direct.push({ node: property, name, member, receiver });
				}
			},
			"Program:exit"() {
				if (!tracker.found("AgentSession")) {
					context.report({ loc: { line: 1, column: 0 }, messageId: "noSessionClass" });
					return;
				}
				for (const { node, name, member, receiver } of direct) {
					if (jobManagers.holds(receiver)) {
						// Outside AgentSession's members no transition is read: a helper the members call is not.
						if (member) member.facts.direct = true;
						else context.report({ node, messageId: "outside", data: { name } });
					} else {
						const part = jobManagers.unresolved(receiver);
						if (part) context.report({ node, messageId: "unresolved", data: { type: text(part) } });
					}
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
			},
		});
	},
};
