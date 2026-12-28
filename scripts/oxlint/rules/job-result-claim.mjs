// omp/job-result-claim: a settled async job's result reaches its owner through the job manager's one claim on it,
// and only the read-only views see it without one.
//
// Every route that hands a settled job's result to its owner (`wait`, a kill, an eval cell's or a vibe `wait`, a
// sink's delivery as the session's yield queue injects it, the marked IRC owner report) first takes the result's
// claim, `AsyncJobManagerApi.claimResult` (one compare-and-set), and hands over only the claim's payload. The views
// that show a result and hand nothing over (`proc://<id>`, the jobs sheet, and the worker wire that serves a worker's
// call) take `inspectResult`, which claims nothing. Both build the payload in async/job-manager.ts (`payloadOf`), so
// no route reads a row's result itself. In packages/coding-agent/src this rule holds:
// - the files that read a member named `resultText` or `errorText` (`x.resultText`, `x?.errorText`,
//   `x["resultText"]`), and how many such reads each holds, are exactly RESULT_READS below, each with why its reads
//   hand no row's result past the claim. An assignment to the member (`job.resultText = text`) is no read; a
//   compound one (`+=`, `??=`) is;
// - `inspectResult(` is called only in the files of INSPECTORS (`x.inspectResult(`, `x?.inspectResult(`,
//   `x["inspectResult"](`).
// It counts by the member's name alone, not by the receiver's type: oxlint gives a plugin no types, and a job row
// reaches most readers through a call whose result type the file does not declare (`manager.getJob(id)`), which
// lib/receivers.mjs cannot follow. So a read of another object's member of the same name is counted and listed too
// (the browser tools' CDP and WebMCP `errorText`).
// What it cannot see: a read of `structured` (the third field of a result; the name is too common to count by name);
// a computed member whose key is not a string literal (`row[field]`); destructuring (`const { resultText } = row`);
// a spread, copy or serialization of a row (`{ ...row }`, `Object.assign`, `JSON.stringify(row)`); a call of
// `inspectResult` by name over the worker wire (`callSync("inspectResult", …)`, async-jobs-remote.ts); and a listed
// file that was deleted. The runtime census, packages/coding-agent/test/async-job-result-claim-census.test.ts, covers
// the first four on the routes it drives: it records every read of a settled row's `resultText`, `errorText` and
// `structured` while each route runs, and fails one the manager's `claimResult` or `inspectResult` did not make.
import { calledMember, memberName, reportCensus, sourcePath } from "../lib/call-sites.mjs";

/** The files that read `resultText` or `errorText`, with how many reads each holds and why none bypasses the claim. */
const RESULT_READS = {
	"async/job-manager.ts": {
		reads: 10,
		why:
			"the manager's own rows: `payloadOf` builds the payload `claimResult` and `inspectResult` return (4), " +
			"`#resultRefusal` finds an empty row for them (2), and `backgroundJob` and `unwatchJobs` queue a skipped " +
			"delivery's text again (4), which the session injects only once its own claim on the result is won",
	},
	"async/job-control.ts": {
		reads: 4,
		why:
			"`buildJobResult` renders a job snapshot's result, which `snapshotJobs` copies only from the payload of " +
			"the caller's claim or inspection",
	},
	"tools/vibe.ts": {
		reads: 1,
		why: "`vibe_wait` renders a settled entry's `resultText`, which the vibe runtime fills only from its claim",
	},
	"thread/services/async-jobs.ts": {
		reads: 2,
		why:
			"`toJobWire`, the worker wire's copy of main's row; a worker's routes hand a result over only through " +
			"`claimResult` on main, over the wire",
	},
	"thread/services/async-jobs-remote.ts": {
		reads: 2,
		why: "a worker's `RemoteAsyncJob` copies the wire row; a worker's routes claim on main's row",
	},
	"tools/browser/console-capture.ts": {
		reads: 2,
		why: "a failed request's `errorText` (CDP and the page's request), no job row",
	},
	"tools/browser/network.ts": { reads: 1, why: "a failed request's `errorText`, no job row" },
	"tools/browser/webmcp.ts": { reads: 1, why: "a WebMCP invocation response's `errorText`, no job row" },
};

/** The files that may call `inspectResult(`, with why each hands nothing over. */
const INSPECTORS = {
	"async/job-manager.ts": "the job manager itself",
	"internal-urls/proc-protocol.ts": "`proc://<id>` shows a settled result and leaves its delivery as it was",
	"session/async-job-views.ts": "the jobs sheet shows a settled job's output and leaves its delivery as it was",
	"thread/services/async-jobs.ts": "the worker wire serves a worker's inspection on main's manager",
	"thread/services/async-jobs-remote.ts": "a worker's manager asks main for an inspection",
};

const RULE_FILE = "scripts/oxlint/rules/job-result-claim.mjs";

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"A settled job's result is read only inside the job manager's claim or inspection: only the listed files " +
				"read `resultText` or `errorText`, each its listed count, and only the listed views call `inspectResult`.",
		},
		messages: {
			unlisted:
				"A read of `.resultText` or `.errorText` in a file RESULT_READS does not list: a settled job's result " +
				"reaches its owner only as the payload of the job manager's `claimResult` (a route that hands it over) or " +
				"`inspectResult` (a view that hands nothing over). Use the payload of the claim or inspection this route " +
				`takes; for another object's member of that name, add this file to RESULT_READS in ${RULE_FILE} with ` +
				"its count and why.",
			more:
				"A read of `.resultText` or `.errorText` beyond the {{expected}} RESULT_READS lists for this file in " +
				`${RULE_FILE}: hand over the payload of the result's claim, not the row's own field, or update the ` +
				"list with why this read hands no result past the claim.",
			fewer:
				"This file holds {{found}} read(s) of `.resultText` or `.errorText`; RESULT_READS in " +
				`${RULE_FILE} lists {{expected}}. Update the list to the reads the file holds.`,
			inspect:
				"`inspectResult(` in a file that may not see a settled job's result without its claim: only the views of " +
				`INSPECTORS in ${RULE_FILE} (proc://, the jobs sheet, the worker wire) inspect a result. A route that ` +
				"hands the result to its owner takes `claimResult` instead; a new view goes on the list with why it " +
				"hands nothing over.",
		},
		schema: [],
	},
	create(context) {
		const file = sourcePath(context);
		if (file === undefined) return {};
		/** the counted reads, in source order */
		const reads = [];
		return {
			MemberExpression(node) {
				const name = node.property.type === "PrivateIdentifier" ? undefined : memberName(node);
				// A plain assignment to the member (`job.resultText = text`) writes it; every other use reads it.
				const parent = node.parent;
				const written = parent?.type === "AssignmentExpression" && parent.operator === "=" && parent.left === node;
				if ((name === "resultText" || name === "errorText") && !written) reads.push(node);
			},
			CallExpression(node) {
				if (calledMember(node)?.name === "inspectResult" && !(file in INSPECTORS)) {
					context.report({ node, messageId: "inspect" });
				}
			},
			"Program:exit"() {
				reportCensus(context, reads, RESULT_READS[file]?.reads ?? 0, {
					unlisted: "unlisted",
					more: "more",
					fewer: "fewer",
				});
			},
		};
	},
};
