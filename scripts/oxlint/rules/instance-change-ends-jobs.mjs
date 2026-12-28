// omp/instance-change-ends-jobs: in `AgentSession` (packages/coding-agent/src/session/agent-session.ts), a transition
// that ends the owner's jobs gives the session a new instance, and one that gives it a new instance ends the owner's
// jobs.
//
// - A member that calls `this.#cancelOwnAsyncJobs(` or `this.#retireOwnAsyncWork(` ends what its conversation asked
//   for, so it is another conversation: it also calls `this.#beginInstanceChange()`, or is listed in
//   ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION with why no conversation goes on as this one. A session that kept its
//   instance would lose the report its conversation still waits for.
// - A member that calls `this.#beginInstanceChange()` also cancels or retires the owner's jobs: a task job a session
//   registers with no conversation bound is owned by the session's agent id, and stays with its conversation only
//   because each instance change ends that owner's jobs with their pending deliveries.
// A listed member that no longer ends the jobs, or now begins an instance change, is reported too.
import { callsOwnPrivate, classMemberTracker, mergeVisitors } from "../lib/class-members.mjs";
import { repoPath } from "../repo-path.mjs";

const SESSION_FILE = "packages/coding-agent/src/session/agent-session.ts";
const RULE_FILE = "scripts/oxlint/rules/instance-change-ends-jobs.mjs";

/** The AgentSession members that end the owner's jobs and keep the instance, with why. */
const ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION = {
	"#disposeOwnedAsyncJobs": "disposal ends the session itself: no conversation goes on in it",
};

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
			staleKeep:
				"ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION lists AgentSession.{{member}}, which {{why}}. " +
				`Remove it from ${RULE_FILE}.`,
		},
		schema: [],
	},
	create(context) {
		if (repoPath(context) !== SESSION_FILE) return {};
		const tracker = classMemberTracker(["AgentSession"]);
		return mergeVisitors(tracker.visitors, {
			CallExpression(node) {
				const member = tracker.current("AgentSession");
				if (!member) return;
				if (callsOwnPrivate(node, "beginInstanceChange")) member.facts.begins = true;
				if (callsOwnPrivate(node, "cancelOwnAsyncJobs") || callsOwnPrivate(node, "retireOwnAsyncWork")) {
					member.facts.ends = true;
				}
			},
			"Program:exit"() {
				if (!tracker.found("AgentSession")) {
					context.report({ loc: { line: 1, column: 0 }, messageId: "noSessionClass" });
					return;
				}
				const records = tracker.members("AgentSession");
				for (const record of records.values()) {
					const at = record.node.key ?? record.node;
					const listed = Object.hasOwn(ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION, record.key);
					if (record.facts.ends && !record.facts.begins && !listed) {
						context.report({ node: at, messageId: "endsWithoutChange", data: { member: record.key } });
					}
					if (record.facts.begins && !record.facts.ends) {
						context.report({ node: at, messageId: "changeWithoutEnd", data: { member: record.key } });
					}
				}
				for (const key of Object.keys(ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION)) {
					const record = records.get(key);
					const why = !record
						? "is no member of the class"
						: !record.facts.ends
							? "no longer ends the owner's jobs"
							: record.facts.begins
								? "now gives the session a new instance"
								: undefined;
					if (why === undefined) continue;
					const at = record?.node.key ?? tracker.classNode("AgentSession").id;
					context.report({ node: at, messageId: "staleKeep", data: { member: key, why } });
				}
			},
		});
	},
};
