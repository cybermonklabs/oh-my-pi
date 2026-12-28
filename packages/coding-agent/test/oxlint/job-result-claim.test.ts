/**
 * omp/job-result-claim (scripts/oxlint/rules/job-result-claim.mjs): `payloadOf` builds a settled job's result only for
 * the job manager's `claimResult` and `inspectResult`; every other read of `resultText`, `errorText` or `structured`
 * is at a listed site, each as often as listed; nothing copies a job row or reads it by a key the rule cannot read;
 * `claimResult` and `inspectResult` are only called, and only the read-only views call `inspectResult`.
 * Real oxlint over scripts/oxlint/fixtures/job-result-claim: each read, copy and call planted in `bad` is found at its
 * line, the same shapes on what is no job row stay quiet, and `good`, which holds the listed sites of the real tree
 * with their listed counts, the claim's and the inspection's callers, and the worker wire, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SRC = "packages/coding-agent/src/";

describe("omp/job-result-claim", () => {
	it("finds each planted read, copy and inspection, and each route that builds a payload without the claim", async () => {
		const findings = await lintFixture("job-result-claim", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file.replace(SRC, "")}:${line}`)).toEqual([
			// A listed site whose reads are gone: the list is stale.
			"omp/job-result-claim async/job-control.ts:1",
			// The snapshot inspects a result it would hand over, then reads the row past its listed reads.
			"omp/job-result-claim async/job-control.ts:4",
			"omp/job-result-claim async/job-control.ts:9",
			// The manager: a member that returns a row and is not in ROW_API, `payloadOf` in a new member (the
			// reader's `resultOf`), an inspection the manager takes of itself, and a read of the row's own field.
			"omp/job-result-claim async/job-manager.ts:11",
			"omp/job-result-claim async/job-manager.ts:77",
			"omp/job-result-claim async/job-manager.ts:82",
			"omp/job-result-claim async/job-manager.ts:83",
			// A delivery copied whole: its type names a job row in a type argument (`Pick<AsyncJob, …>`).
			"omp/job-result-claim async/job-manager.ts:117",
			// proc:// may inspect, but it may not read the row's result itself.
			"omp/job-result-claim internal-urls/proc-protocol.ts:3",
			// Reads at an unlisted site: a member, an optional one, a compound assignment, `structured`, a string key.
			"omp/job-result-claim session/planted-reader.ts:2",
			"omp/job-result-claim session/planted-reader.ts:3",
			"omp/job-result-claim session/planted-reader.ts:4",
			"omp/job-result-claim session/planted-reader.ts:5",
			"omp/job-result-claim session/planted-reader.ts:6",
			// On a job row: a key the rule cannot read (a typed row, an element of `getAllJobs()`, an element of
			// `getRecentJobs()` by a template key), a rest element, a spread, `Object.entries`, `claimResult` taken,
			// `Reflect.get`, `inspectResult` called by name; the same shapes on a table stay quiet (line 14); a pattern
			// that names all three fields before its rest reads each and copies none (line 15).
			"omp/job-result-claim session/planted-row-uses.ts:3",
			"omp/job-result-claim session/planted-row-uses.ts:4",
			"omp/job-result-claim session/planted-row-uses.ts:6",
			"omp/job-result-claim session/planted-row-uses.ts:7",
			"omp/job-result-claim session/planted-row-uses.ts:8",
			"omp/job-result-claim session/planted-row-uses.ts:9",
			"omp/job-result-claim session/planted-row-uses.ts:10",
			"omp/job-result-claim session/planted-row-uses.ts:11",
			"omp/job-result-claim session/planted-row-uses.ts:12",
			"omp/job-result-claim session/planted-row-uses.ts:15",
			"omp/job-result-claim session/planted-row-uses.ts:15",
			"omp/job-result-claim session/planted-row-uses.ts:15",
			// Inspections in a file that is no view: a call, an optional call, a string-keyed call.
			"omp/job-result-claim tools/planted-inspect.ts:2",
			"omp/job-result-claim tools/planted-inspect.ts:3",
			"omp/job-result-claim tools/planted-inspect.ts:4",
			// The reader's new route in a new file: a destructured result, a computed key typed to the fields, and
			// `inspectResult` destructured off the manager and called with `.call`.
			"omp/job-result-claim tools/review8-escape.ts:7",
			"omp/job-result-claim tools/review8-escape.ts:7",
			"omp/job-result-claim tools/review8-escape.ts:13",
			"omp/job-result-claim tools/review8-escape.ts:13",
			"omp/job-result-claim tools/review8-escape.ts:18",
			// A listed reader that no longer reads: the list is stale.
			"omp/job-result-claim tools/vibe.ts:1",
		]);
	});

	it("passes the listed sites at their counts beside the claim's callers, the views and the worker wire", async () => {
		expect(await lintFixture("job-result-claim", "good")).toEqual([]);
	});
});
