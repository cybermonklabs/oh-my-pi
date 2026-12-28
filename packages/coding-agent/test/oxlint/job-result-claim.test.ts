/**
 * omp/job-result-claim (scripts/oxlint/rules/job-result-claim.mjs): a job row holds no settled result (the job manager
 * holds it beside the row; test/async-job-result-payload.types.ts holds that by type), so the rule keeps only what a
 * type cannot say: only the read-only views call `inspectResult`, and only directly, never taking it off the manager.
 * Real oxlint over scripts/oxlint/fixtures/job-result-claim: each inspection and each take planted in `bad` is found
 * at its line, `claimResult` taken stays quiet, and `good`, which holds the manager's own reads of its map, the claim's
 * callers, the views and the worker wire, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SRC = "packages/coding-agent/src/";

describe("omp/job-result-claim", () => {
	it("finds each inspection outside the views and each inspectResult taken off the manager", async () => {
		const findings = await lintFixture("job-result-claim", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file.replace(SRC, "")}:${line}`)).toEqual([
			// The snapshot hands a result to its owner (`wait`, a kill), yet inspects it instead of taking its claim.
			"omp/job-result-claim async/job-control.ts:4",
			// The manager hands a result out through an inspection it takes of itself (the reader's `resultTextOf`).
			"omp/job-result-claim async/job-manager.ts:18",
			// `inspectResult` taken: `.bind`, `.call`, a reference, `Reflect.get` (taken, and named in a call), a key
			// typed to its name; then called by name, as the worker wire calls it. `claimResult` taken (line 9) is quiet.
			"omp/job-result-claim session/planted-taken.ts:3",
			"omp/job-result-claim session/planted-taken.ts:4",
			"omp/job-result-claim session/planted-taken.ts:5",
			"omp/job-result-claim session/planted-taken.ts:6",
			"omp/job-result-claim session/planted-taken.ts:6",
			"omp/job-result-claim session/planted-taken.ts:7",
			"omp/job-result-claim session/planted-taken.ts:8",
			// Inspections in a file that is no view: a call, an optional call, a string-keyed call.
			"omp/job-result-claim tools/planted-inspect.ts:2",
			"omp/job-result-claim tools/planted-inspect.ts:3",
			"omp/job-result-claim tools/planted-inspect.ts:4",
			// The reader's route (round 8): `inspectResult` destructured off the manager, then called with `.call`.
			"omp/job-result-claim tools/review8-escape.ts:5",
		]);
	});

	it("passes the manager's own reads, the claim's callers, the views and the worker wire", async () => {
		expect(await lintFixture("job-result-claim", "good")).toEqual([]);
	});
});
