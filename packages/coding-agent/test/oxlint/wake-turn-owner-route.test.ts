/**
 * omp/wake-turn-owner-route (scripts/oxlint/rules/wake-turn-owner-route.mjs): the wake monitor in task/executor.ts
 * registers one task job bound by the owner rule and settles it only with the owner's report; the file sends to the
 * IRC bus exactly once, through `sendToWaker`, the one sender `wakeRelaySender()` gives the relay that skips the
 * owner, and has no `.send` and no name of the full bus; and the monitor's call of the relay names the owner exactly
 * where the owner's report takes its own route. Elsewhere in src the sender's name and an `export *` of irc/bus are
 * reported. Real oxlint over scripts/oxlint/fixtures/wake-turn-owner-route: each site planted in `bad` is found at its
 * line, and `good`, a monitor and relay of the same shape as the real ones and a reader of the bus's view elsewhere,
 * is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const EXECUTOR = "packages/coding-agent/src/task/executor.ts";
const ELSEWHERE = "packages/coding-agent/src/modes/planted-bus.ts";

describe("omp/wake-turn-owner-route", () => {
	it("finds each planted site: sends past the one sender, unbound jobs, outcomes settled around the report, relays to the owner", async () => {
		const findings = await lintFixture("wake-turn-owner-route", "bad");

		// Each finding's place, and the words in its message that name what broke there.
		const expected: Array<[string, string]> = [
			// Outside task/executor.ts: the sender imported, an `export *` of irc/bus, and the sender read as a name, as
			// a property and by a literal key.
			[`${ELSEWHERE}:1`, "`wakeRelaySender` outside task/executor.ts and irc/bus.ts"],
			[`${ELSEWHERE}:3`, "`export *` from irc/bus"],
			[`${ELSEWHERE}:7`, "`wakeRelaySender` outside task/executor.ts and irc/bus.ts"],
			[`${ELSEWHERE}:7`, "`wakeRelaySender` outside task/executor.ts and irc/bus.ts"],
			[`${ELSEWHERE}:7`, "`wakeRelaySender` outside task/executor.ts and irc/bus.ts"],
			// The full bus's names imported, and three sends through the sender where one is allowed.
			[`${EXECUTOR}:1`, "`IrcBusApi` in task/executor.ts reaches the full IRC bus"],
			[`${EXECUTOR}:1`, "`IrcBus` in task/executor.ts reaches the full IRC bus"],
			[`${EXECUTOR}:1`, "sends to the IRC bus 3 time(s)"],
			// The sender imported under another name, the hub runtime imported, and an `export *` of irc/bus.
			[`${EXECUTOR}:2`, "`wakeRelaySender` is imported or exported under another name"],
			[`${EXECUTOR}:3`, "`createAgentHubRuntime` in task/executor.ts reaches the full IRC bus"],
			[`${EXECUTOR}:5`, "`export *` from irc/bus"],
			// The monitor registers two task jobs, and never settles one by `.settle(wakeJob.outcome)`.
			[`${EXECUTOR}:9`, 'registers 2 task job(s) (`.register("task", …)`)'],
			[`${EXECUTOR}:9`, "settles the wake job's outcome by `.settle(wakeJob.outcome)` 0 time(s)"],
			// A job bound from a binding the owner rule did not give, then a job with no binding.
			[`${EXECUTOR}:14`, "takes `ownerInstanceId` from somewhere other than the owner rule"],
			[`${EXECUTOR}:15`, "passes no `ownerInstanceId` in its options object"],
			// The outcome resolved and rejected directly, and handed to another call.
			[`${EXECUTOR}:20`, "The wake job's outcome is settled here directly"],
			[`${EXECUTOR}:21`, "The wake job's outcome is settled here directly"],
			[`${EXECUTOR}:22`, "`wakeJob.outcome` is handed to a call other than `.settle(`"],
			// Sends past the sender: through `IrcBus.global()`, and the reader's `createAgentHubRuntime().irc.send(msg)`.
			[`${EXECUTOR}:24`, "`.send` in task/executor.ts"],
			[`${EXECUTOR}:24`, "`IrcBus` in task/executor.ts reaches the full IRC bus"],
			[`${EXECUTOR}:25`, "`.send` in task/executor.ts"],
			[`${EXECUTOR}:25`, "`createAgentHubRuntime` in task/executor.ts reaches the full IRC bus"],
			// The relay told no owner: it messages the owner whose report has its own route.
			[`${EXECUTOR}:26`, "`ownerReportedId` must read `<condition> ? <owner> : undefined`"],
			// The owner skipped under the wake job alone: not where the IRC route reports, and where no route does.
			[`${EXECUTOR}:27`, "takes its own route at line 23 (`sendUnconfirmedOwnerReport`)"],
			[`${EXECUTOR}:27`, "`wakeJob` is no `&&` term of the tests of any owner route"],
			// The owner skipped under an error, where no route reports.
			[`${EXECUTOR}:28`, "`error` is no `&&` term of the tests of any owner route"],
			// A relay call whose owner the rule cannot read.
			[`${EXECUTOR}:29`, "passes its first argument in a form this rule cannot read"],
			// A sender bound outside the relay that sends, a send before the loop's owner skip, and one outside any loop.
			[`${EXECUTOR}:35`, "this binding is not in the relay that sends"],
			[`${EXECUTOR}:37`, "This send to the IRC bus is not in a loop that first skips the owner"],
			[`${EXECUTOR}:40`, "This send to the IRC bus is not in a loop that first skips the owner"],
			// The relay is exported and takes a second sender, is called outside the monitor, and is held as a value.
			[`${EXECUTOR}:45`, "The wake-turn relay `relayToWakers` is exported"],
			[`${EXECUTOR}:46`, "`wakeRelaySender` occurs here beyond its import"],
			[`${EXECUTOR}:54`, "`relayToWakers` is called outside the wake monitor"],
			[`${EXECUTOR}:57`, "`relayToWakers` is used here other than as the callee of a call"],
			// The full bus's type, the bus's `send` taken off the view, a third sender, and a sender handed on.
			[`${EXECUTOR}:60`, "`IrcBusApi` in task/executor.ts reaches the full IRC bus"],
			[`${EXECUTOR}:61`, "`.send` in task/executor.ts"],
			[`${EXECUTOR}:63`, "`wakeRelaySender` occurs here beyond its import"],
			[`${EXECUTOR}:64`, "`sendToWaker` is used here other than as the callee of a call"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/wake-turn-owner-route ${at}`),
		);
		// Two findings may share a line, so each expected one takes the first finding there whose message holds its words.
		const left = findings.map(({ file, line, message }) => ({ at: `${file}:${line}`, message }));
		const missing = expected.filter(([at, words]) => {
			const index = left.findIndex(finding => finding.at === at && finding.message.includes(words));
			if (index >= 0) left.splice(index, 1);
			return index < 0;
		});
		expect(missing).toEqual([]);
		expect(left).toEqual([]);
	});

	it("passes a monitor whose one job is bound by the owner rule, and a relay that skips the owner", async () => {
		expect(await lintFixture("wake-turn-owner-route", "good")).toEqual([]);
	});
});
