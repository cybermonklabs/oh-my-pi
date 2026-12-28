// omp/task-job-registration: every task job a production file registers is in the census, with why its result
// never reaches another conversation as its task result.
//
// A task job is owned by a session's agent id (its `ownerId`). Every transition that gives a session another
// conversation cancels or retires that owner's jobs with their pending deliveries (AgentSession's
// `#cancelOwnAsyncJobs` and `#retireOwnAsyncWork`), so an owned job's result stays with the conversation that
// started it. The wake monitor's job in task/executor.ts is bound to its conversation by the owner rule instead
// (omp/wake-turn-owner-route). In packages/coding-agent/src this rule holds:
// - every `<x>.register("task", …)` outside task/executor.ts passes `ownerId` in its options object. A registration
//   is a job's when it has the job manager's shape, `register(type, label, run, options?)`: a renderer registry's
//   `register("task", renderer)` starts no job;
// - the files with such calls, and how many each holds, are exactly TASK_JOBS below;
// - a registration on a job manager (a receiver whose name ends in `manager`, any case) whose type is not a string
//   literal is in CALLER_TYPED: a task job registered there is not counted above, so each such site says where its
//   task jobs are counted.
// A comment is no call, so a commented-out registration does not count. task/executor.ts also reports each listed
// file that no longer exists.
import { existsSync } from "node:fs";
import {
	calledMember,
	endName,
	FIRST_LINE,
	isJobRegistration,
	literalString,
	propertyOf,
	reportCensus,
	sourceFile,
	sourcePath,
} from "../lib/call-sites.mjs";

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

/** The job-manager registrations whose type their caller names, with where the task jobs they register are counted. */
const CALLER_TYPED = {
	"thread/services/async-jobs.ts": {
		sites: 1,
		why: "the worker side's wire forwarder registers the type its worker's call named: that call is one of TASK_JOBS",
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
				"A job manager's registration whose type is not a string literal, in a file CALLER_TYPED does not list: " +
				"a task job registered here is not counted. Name the type as a literal, or add this file to " +
				`CALLER_TYPED in ${RULE_FILE} with where its task jobs are counted.`,
			callerTypedMore:
				"A job manager's registration with a non-literal type beyond the {{expected}} CALLER_TYPED lists for " +
				`this file in ${RULE_FILE}. Update the list with where its task jobs are counted.`,
			callerTypedFewer:
				"This file holds {{found}} job-manager registration(s) with a non-literal type; CALLER_TYPED in " +
				`${RULE_FILE} lists {{expected}}. Update the list to the calls the file holds.`,
			missingFile:
				`{{file}} is listed in ${RULE_FILE} but does not exist. Remove it from the list, or move its entry to ` +
				"the file that now holds its registrations.",
		},
		schema: [],
	},
	create(context) {
		const file = sourcePath(context);
		if (file === undefined) return {};
		const taskJobs = [];
		const callerTyped = [];
		return {
			CallExpression(node) {
				if (!isJobRegistration(node)) return;
				const type = literalString(node.arguments[0]);
				if (type === "task") {
					taskJobs.push(node);
					if (file !== ANCHOR && node.arguments[3]?.type === "ObjectExpression" && !propertyOf(node.arguments[3], "ownerId")) {
						context.report({ node, messageId: "unowned" });
					}
				} else if (type === undefined && /manager$/i.test(endName(calledMember(node).receiver) ?? "")) {
					callerTyped.push(node);
				}
			},
			"Program:exit"() {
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
		};
	},
};
