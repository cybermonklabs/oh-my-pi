/**
 * omp/instance-change-ends-jobs (scripts/oxlint/rules/instance-change-ends-jobs.mjs): in AgentSession, a transition
 * that ends the owner's jobs gives the session a new instance, and one that gives it a new instance ends the owner's
 * jobs; a transition ends them through a listed job ender or a job-ending call on a job manager, however the manager
 * is reached. Real oxlint over scripts/oxlint/fixtures/instance-change-ends-jobs: each planted disagreement in `bad`
 * is found at its member, and `good`, whose disposal is the listed exception, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SESSION = "packages/coding-agent/src/session/agent-session.ts";

describe("omp/instance-change-ends-jobs", () => {
	it("finds each transition whose instance change and job retirement disagree, and the stale lists", async () => {
		const findings = await lintFixture("instance-change-ends-jobs", "bad");

		expect(findings.map(({ rule, file, line, message }) => ({ rule, at: `${file}:${line}`, message }))).toEqual([
			// A listed job ender that no longer ends a job on the job manager.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:15`,
				message: expect.stringContaining("OWNER_JOB_ENDERS lists AgentSession.#retireOwnAsyncWork"),
			},
			// Retires the owner's jobs and keeps the instance.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:24`,
				message: expect.stringContaining("AgentSession.#resetSessionContext cancels or retires"),
			},
			// Begins an instance change and leaves the owner's jobs running.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:28`,
				message: expect.stringContaining("AgentSession.#branchFromBtw gives the session a new instance"),
			},
			// The listed disposal now begins an instance change.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:32`,
				message: expect.stringContaining("#disposeOwnedAsyncJobs, which now gives the session a new instance"),
			},
			// Cancels the owner's jobs on the job manager directly, and keeps the instance.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:37`,
				message: expect.stringContaining("AgentSession.#stopOwnJobs cancels or retires"),
			},
			// The same through an alias of the job manager.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:41`,
				message: expect.stringContaining("AgentSession.#stopThroughAlias cancels or retires"),
			},
		]);
	});

	it("passes a session whose transitions agree, with disposal the listed exception", async () => {
		expect(await lintFixture("instance-change-ends-jobs", "good")).toEqual([]);
	});
});
