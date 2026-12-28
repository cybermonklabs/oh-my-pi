/**
 * omp/task-job-registration (scripts/oxlint/rules/task-job-registration.mjs): every task job a production file
 * registers outside task/executor.ts passes its owner, the files that register one are exactly the census's, and
 * a job manager's registration with a type its caller names is listed. Real oxlint over
 * scripts/oxlint/fixtures/task-job-registration: each site planted in `bad` is found at its line, and `good`, the
 * census's files with their counts beside a commented-out registration and a registry that is no job manager, is
 * clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SRC = "packages/coding-agent/src/";

describe("omp/task-job-registration", () => {
	it("finds each planted site: unowned, unlisted, beyond or short of the census, and a missing file", async () => {
		const findings = await lintFixture("task-job-registration", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file.replace(SRC, "")}:${line}`)).toEqual([
			// The owner in a spread, and options passed in a variable through an optional call: neither passes it.
			"omp/task-job-registration eval/agent-bridge.ts:2",
			"omp/task-job-registration modes/controllers/tan-command-controller.ts:2",
			// Job managers' registrations whose type the caller names, in a file not listed.
			"omp/task-job-registration planted/caller-type.ts:9",
			"omp/task-job-registration planted/caller-type.ts:10",
			// A task job in a file the census does not list.
			"omp/task-job-registration planted/new-site.ts:9",
			// vibe/runtime.ts is listed and does not exist.
			"omp/task-job-registration task/executor.ts:1",
			// The owner named only in the job's callback.
			"omp/task-job-registration task/index.ts:3",
			// A second job where the census lists one, and one job where it lists two.
			"omp/task-job-registration task/restore.ts:3",
			"omp/task-job-registration task/workpool.ts:1",
			// The listed forwarder no longer registers a type its caller names.
			"omp/task-job-registration thread/services/async-jobs.ts:1",
		]);
	});

	it("passes a tree that holds exactly the census's registrations, each owned", async () => {
		expect(await lintFixture("task-job-registration", "good")).toEqual([]);
	});
});
