/**
 * omp/wake-turn-owner-route (scripts/oxlint/rules/wake-turn-owner-route.mjs): the wake monitor in task/executor.ts
 * registers one task job bound by the owner rule and settles it only with the owner's report, the file's one send to
 * the IRC bus (however the bus is reached) is the relay that skips the owner, and the monitor's call of the relay
 * names the owner exactly where the owner's report takes its own route. Real oxlint over
 * scripts/oxlint/fixtures/wake-turn-owner-route: each site planted in `bad` is found at its line, `typed` (the good
 * tree with a send through a `Pick` of the bus and one through a type of another file) has both found, and `good`, a
 * monitor and relay of the same shape as the real ones, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const EXECUTOR = "packages/coding-agent/src/task/executor.ts";

describe("omp/wake-turn-owner-route", () => {
	it("finds each planted site: unbound jobs, outcomes settled around the report, relays to the owner", async () => {
		const findings = await lintFixture("wake-turn-owner-route", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// Four sends to the bus in the file, one through `IrcBus.global()` in the monitor.
			`omp/wake-turn-owner-route ${EXECUTOR}:1`,
			// The monitor registers two task jobs, and never settles one by `.settle(wakeJob.outcome)`.
			`omp/wake-turn-owner-route ${EXECUTOR}:3`,
			`omp/wake-turn-owner-route ${EXECUTOR}:3`,
			// A job bound from a binding the owner rule did not give, then a job with no binding.
			`omp/wake-turn-owner-route ${EXECUTOR}:8`,
			`omp/wake-turn-owner-route ${EXECUTOR}:9`,
			// The outcome resolved and rejected directly, and handed to another call.
			`omp/wake-turn-owner-route ${EXECUTOR}:14`,
			`omp/wake-turn-owner-route ${EXECUTOR}:15`,
			`omp/wake-turn-owner-route ${EXECUTOR}:16`,
			// The send through `IrcBus.global()` skips no owner.
			`omp/wake-turn-owner-route ${EXECUTOR}:18`,
			// The relay told no owner: it messages the owner whose report has its own route.
			`omp/wake-turn-owner-route ${EXECUTOR}:19`,
			// The owner skipped under the wake job alone: not where the IRC route reports, and where no route does.
			`omp/wake-turn-owner-route ${EXECUTOR}:20`,
			`omp/wake-turn-owner-route ${EXECUTOR}:20`,
			// The owner skipped under an error, where no route reports.
			`omp/wake-turn-owner-route ${EXECUTOR}:21`,
			// A relay call whose owner the rule cannot read.
			`omp/wake-turn-owner-route ${EXECUTOR}:22`,
			// A send before the loop's owner skip, and one outside any loop.
			`omp/wake-turn-owner-route ${EXECUTOR}:28`,
			`omp/wake-turn-owner-route ${EXECUTOR}:31`,
			// The relay is exported, called outside the monitor, and held as a value.
			`omp/wake-turn-owner-route ${EXECUTOR}:35`,
			`omp/wake-turn-owner-route ${EXECUTOR}:43`,
			`omp/wake-turn-owner-route ${EXECUTOR}:46`,
		]);
	});

	it("counts a send through a receiver typed with a part of the bus, and finds one whose type it cannot read", async () => {
		const findings = await lintFixture("wake-turn-owner-route", "typed");

		expect(findings.map(({ rule, file, line, message }) => ({ rule, at: `${file}:${line}`, message }))).toEqual([
			// The relay's send and the helper's, through `Pick<IrcBus, "send">`: two sends to the bus.
			{
				rule: "omp/wake-turn-owner-route",
				at: `${EXECUTOR}:1`,
				message: expect.stringContaining("sends to the IRC bus 2 time(s)"),
			},
			// The helper's send skips no owner.
			{
				rule: "omp/wake-turn-owner-route",
				at: `${EXECUTOR}:40`,
				message: expect.stringContaining("This send to the IRC bus is not in a loop"),
			},
			// A courier whose type is of another file: it may be the bus.
			{
				rule: "omp/wake-turn-owner-route",
				at: `${EXECUTOR}:44`,
				message: expect.stringContaining("whose type this rule cannot read (`WakeCourier`"),
			},
		]);
	});

	it("passes a monitor whose one job is bound by the owner rule, and a relay that skips the owner", async () => {
		expect(await lintFixture("wake-turn-owner-route", "good")).toEqual([]);
	});
});
