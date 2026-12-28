/**
 * omp/wake-turn-owner-route (scripts/oxlint/rules/wake-turn-owner-route.mjs): the wake monitor in task/executor.ts
 * registers one task job bound by the owner rule and settles it only with the owner's report, and the file's one
 * `bus.send(` is the relay that skips the owner. Real oxlint over scripts/oxlint/fixtures/wake-turn-owner-route:
 * each site planted in `bad` is found at its line, and `good`, a monitor and relay of the same shape as the real
 * ones, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const EXECUTOR = "packages/coding-agent/src/task/executor.ts";

describe("omp/wake-turn-owner-route", () => {
	it("finds each planted site: unbound jobs, outcomes settled around the report, relays to the owner", async () => {
		const findings = await lintFixture("wake-turn-owner-route", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// Two `bus.send(` calls in the file.
			`omp/wake-turn-owner-route ${EXECUTOR}:1`,
			// The monitor registers two task jobs, and never settles one by `.settle(wakeJob.outcome)`.
			`omp/wake-turn-owner-route ${EXECUTOR}:2`,
			`omp/wake-turn-owner-route ${EXECUTOR}:2`,
			// A job bound from a binding the owner rule did not give, then a job with no binding.
			`omp/wake-turn-owner-route ${EXECUTOR}:7`,
			`omp/wake-turn-owner-route ${EXECUTOR}:8`,
			// The outcome resolved and rejected directly, and handed to another call.
			`omp/wake-turn-owner-route ${EXECUTOR}:13`,
			`omp/wake-turn-owner-route ${EXECUTOR}:14`,
			`omp/wake-turn-owner-route ${EXECUTOR}:15`,
			// A relay sent before the loop's owner skip, and one sent outside any loop.
			`omp/wake-turn-owner-route ${EXECUTOR}:21`,
			`omp/wake-turn-owner-route ${EXECUTOR}:24`,
		]);
	});

	it("passes a monitor whose one job is bound by the owner rule, and a relay that skips the owner", async () => {
		expect(await lintFixture("wake-turn-owner-route", "good")).toEqual([]);
	});
});
