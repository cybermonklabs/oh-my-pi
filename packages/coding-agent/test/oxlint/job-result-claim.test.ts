/**
 * omp/job-result-claim (scripts/oxlint/rules/job-result-claim.mjs): only the files the rule lists read a member
 * named `resultText` or `errorText`, each as often as listed, and only the read-only views call `inspectResult`.
 * Real oxlint over scripts/oxlint/fixtures/job-result-claim: each read and call planted in `bad` is found at its
 * line, and `good`, which holds the listed readers with their listed counts, the claim's and the inspection's
 * callers, and the worker wire, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SRC = "packages/coding-agent/src/";

describe("omp/job-result-claim", () => {
	it("finds each planted read and inspection: an extra read, unlisted readers, a lost read, foreign inspects", async () => {
		const findings = await lintFixture("job-result-claim", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file.replace(SRC, "")}:${line}`)).toEqual([
			// The snapshot inspects a result it would hand over, then reads the row past its listed four reads.
			"omp/job-result-claim async/job-control.ts:12",
			"omp/job-result-claim async/job-control.ts:13",
			// proc:// may inspect, but it may not read the row's result itself.
			"omp/job-result-claim internal-urls/proc-protocol.ts:3",
			// Reads in a file not listed: a member, an optional one, a compound assignment, a string-keyed one.
			"omp/job-result-claim session/planted-reader.ts:2",
			"omp/job-result-claim session/planted-reader.ts:3",
			"omp/job-result-claim session/planted-reader.ts:4",
			"omp/job-result-claim session/planted-reader.ts:5",
			// Inspections in a file that is no view: a call, an optional call, a string-keyed call.
			"omp/job-result-claim tools/planted-inspect.ts:2",
			"omp/job-result-claim tools/planted-inspect.ts:3",
			"omp/job-result-claim tools/planted-inspect.ts:4",
			// A listed reader that no longer reads: the list is stale.
			"omp/job-result-claim tools/vibe.ts:1",
		]);
	});

	it("passes the listed readers at their counts beside the claim's callers, the views and the worker wire", async () => {
		expect(await lintFixture("job-result-claim", "good")).toEqual([]);
	});
});
