// omp/task-job-registration: every task job a production file registers is in the census, with why its result
// never reaches another conversation as its task result.
//
// A task job is owned by a session's agent id (its `ownerId`). Every transition that gives a session another
// conversation cancels or retires that owner's jobs with their pending deliveries (AgentSession's
// `#cancelOwnAsyncJobs` and `#retireOwnAsyncWork`), so an owned job's result stays with the conversation that
// started it. The wake monitor's job in task/executor.ts is bound to its conversation by the owner rule instead
// (omp/wake-turn-owner-route). In packages/coding-agent/src this rule holds:
// - a registration is a job's when it has the job manager's shape, `register(type, label, run, options?)`, on any
//   receiver other than a `FinalizationRegistry` (scripts/oxlint/lib/receivers.mjs reads the receiver's type): a
//   renderer registry's `register("task", renderer)` starts no job;
// - its type is a task job's when it spells `"task"`: a string literal, or a name that every declaration in the file
//   gives `"task"` and nothing assigns again (`const kind = "task" as const`, lib/call-sites.mjs `stringConstants`);
// - every task job's registration outside task/executor.ts passes `ownerId` in its options object;
// - the files with task jobs, and how many each holds, are exactly TASK_JOBS below;
// - every other registration whose type spells no string (a parameter, a call's result) is in CALLER_TYPED, whatever
//   its receiver is named: a task job registered there is not counted above, so each such site says where its task
//   jobs are counted, or why it registers none.
// A comment is no call, so a commented-out registration does not count. task/executor.ts also reports each listed
// file that no longer exists.
// What it cannot see: a registration through a computed member (`manager[method](…)`) or a bound `register` taken
// off the manager (`const { register } = manager`), a type spelled by a call or a template with a value, and a
// `FinalizationRegistry` the file declares under another name than its type.
import { existsSync } from "node:fs";
import {
	calledMember,
	FIRST_LINE,
	isJobRegistration,
	propertyOf,
	reportCensus,
	sourceFile,
	sourcePath,
	stringConstants,
} from "../lib/call-sites.mjs";
import { mergeVisitors } from "../lib/class-members.mjs";
import { receiverTracker } from "../lib/receivers.mjs";

/** The files that register task jobs, with how many calls each holds and why each job stays with its conversation. */
const TASK_JOBS = {
	"task/executor.ts": {
		sites: 1,
		why: "the wake monitor's job, bound to the conversation that asked by the owner rule",
	},
	"task/index.ts": { sites: 1, why: "the task tool's subagent run, owned by the calling session" },
	"task/restore.ts": { sites: 1, why: "a restored subagent's run, owned by its parent, the session that resumed it" },
	"task/workpool.ts": { sites: 2, why: "a work pool and its batches, owned by the pool's session" },
	"vibe/runtime.ts": { sites: 1, why: "a vibe turn, owned by the session that started the vibe" },
	"eval/agent-bridge.ts": { sites: 1, why: "an eval cell's agent run, owned by the evaluating session" },
	"modes/controllers/tan-command-controller.ts": {
		sites: 1,
		why: "a /tan clone's run, owned by the session that forked it",
	},
	"security/coordinator.ts": { sites: 1, why: "a security scan, owned by the session that started it" },
};

/**
 * The registrations of the job manager's shape whose type spells no string, with where the task jobs they register
 * are counted, or why they register no job.
 */
const CALLER_TYPED = {
	"thread/services/async-jobs.ts": {
		sites: 1,
		why: "the worker side's wire forwarder registers the type its worker's call named: that call is one of TASK_JOBS",
	},
	"async/auto-background.ts": {
		sites: 1,
		why:
			"a `ToolCallBackgrounder` hook (session id, tool call id, promote) starts no job: the promotion moves a " +
			"running tool call into a job the tool's own call registered",
	},
	"task/isolation-runner.ts": {
		sites: 1,
		why: "a `postmortem` exit hook (label, cleanup, options) starts no job: it waits for an isolated task's cleanup",
	},
};

/** The file that reports a listed file that no longer exists: it is linted whenever the census applies. */
const ANCHOR = "task/executor.ts";
const RULE_FILE = "scripts/oxlint/rules/task-job-registration.mjs";

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Every task job a production file registers is owned or bound, and is in the census with why its result " +
				"stays with its conversation.",
		},
		messages: {
			unowned:
				'This `.register("task", …)` passes no `ownerId` in its options object: an unowned job is not ' +
				"cancelled or retired when its session moves to another conversation, so its result can reach that " +
				"conversation. Pass the owning session's agent id as `ownerId`.",
			unlisted:
				`\`.register("task", …)\` in a file the task-job census does not list. Add the file to TASK_JOBS in ` +
				`${RULE_FILE} with why its job's result never reaches another conversation.`,
			more:
				'`.register("task", …)` beyond the {{expected}} call(s) TASK_JOBS lists for this file in ' +
				`${RULE_FILE}. Update the count, and the reason if it changes.`,
			fewer:
				`This file holds {{found}} \`.register("task", …)\` call(s); TASK_JOBS in ${RULE_FILE} lists ` +
				"{{expected}}. Update the list to the calls the file holds.",
			callerTyped:
				"A registration of the job manager's shape, `register(type, label, run, options?)`, whose type spells " +
				"no string (on any receiver), in a file CALLER_TYPED does not list: a task job registered here is not " +
				`counted. Name the type as a literal, or add this file to CALLER_TYPED in ${RULE_FILE} with where its ` +
				"task jobs are counted, or why it registers no job.",
			callerTypedMore:
				"A registration of the job manager's shape whose type spells no string, beyond the {{expected}} " +
				`CALLER_TYPED lists for this file in ${RULE_FILE}. Update the list with where its task jobs are counted.`,
			callerTypedFewer:
				"This file holds {{found}} registration(s) of the job manager's shape whose type spells no string; " +
				`CALLER_TYPED in ${RULE_FILE} lists {{expected}}. Update the list to the calls the file holds.`,
			missingFile:
				`{{file}} is listed in ${RULE_FILE} but does not exist. Remove it from the list, or move its entry to ` +
				"the file that now holds its registrations.",
		},
		schema: [],
	},
	create(context) {
		const file = sourcePath(context);
		if (file === undefined) return {};
		const strings = stringConstants();
		// A registry's `register(` is exempt here, so only a receiver of the registry's own type is one (`exact`): a
		// type that only mentions a registry (`Map<string, FinalizationRegistry<…>>`) would hide a job registration.
		const finalizers = receiverTracker({ types: ["FinalizationRegistry"], exact: true });
		const registrations = [];
		return mergeVisitors(strings.visitors, finalizers.visitors, {
			CallExpression(node) {
				if (isJobRegistration(node)) registrations.push(node);
			},
			"Program:exit"() {
				const taskJobs = [];
				const callerTyped = [];
				for (const node of registrations) {
					if (finalizers.holds(calledMember(node).receiver)) continue;
					const type = strings.stringOf(node.arguments[0]);
					if (type === "task") {
						taskJobs.push(node);
						if (file !== ANCHOR && !propertyOf(node.arguments[3], "ownerId")) {
							context.report({ node, messageId: "unowned" });
						}
					} else if (type === undefined) {
						callerTyped.push(node);
					}
				}
				reportCensus(context, taskJobs, TASK_JOBS[file]?.sites ?? 0, {
					unlisted: "unlisted",
					more: "more",
					fewer: "fewer",
				});
				reportCensus(context, callerTyped, CALLER_TYPED[file]?.sites ?? 0, {
					unlisted: "callerTyped",
					more: "callerTypedMore",
					fewer: "callerTypedFewer",
				});
				if (file !== ANCHOR) return;
				for (const listed of [...Object.keys(TASK_JOBS), ...Object.keys(CALLER_TYPED)]) {
					if (!existsSync(sourceFile(context, listed))) {
						context.report({ loc: FIRST_LINE, messageId: "missingFile", data: { file: listed } });
					}
				}
			},
		});
	},
};
