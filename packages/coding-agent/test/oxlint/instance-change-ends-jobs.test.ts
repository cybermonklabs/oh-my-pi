/**
 * omp/instance-change-ends-jobs (scripts/oxlint/rules/instance-change-ends-jobs.mjs): in AgentSession, a transition
 * that ends the owner's jobs gives the session a new instance, and one that gives it a new instance ends the owner's
 * jobs; a transition ends them through a listed job ender or a job-ending call on a job manager, however the manager
 * is reached, and no code of the file outside AgentSession's members ends them. Real oxlint over
 * scripts/oxlint/fixtures/instance-change-ends-jobs: each planted disagreement in `bad` is found at its member (a
 * job-ending call on a receiver whose type the rule cannot read, and one in a helper outside the members, at their
 * lines), and `good`, whose disposal is the listed exception, is clean.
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
				at: `${SESSION}:16`,
				message: expect.stringContaining("OWNER_JOB_ENDERS lists AgentSession.#retireOwnAsyncWork"),
			},
			// Retires the owner's jobs and keeps the instance.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:25`,
				message: expect.stringContaining("AgentSession.#resetSessionContext cancels or retires"),
			},
			// Begins an instance change and leaves the owner's jobs running.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:29`,
				message: expect.stringContaining("AgentSession.#branchFromBtw gives the session a new instance"),
			},
			// The listed disposal now begins an instance change.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:33`,
				message: expect.stringContaining("#disposeOwnedAsyncJobs, which now gives the session a new instance"),
			},
			// Cancels the owner's jobs on the job manager directly, and keeps the instance.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:38`,
				message: expect.stringContaining("AgentSession.#stopOwnJobs cancels or retires"),
			},
			// The same through an alias of the job manager.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:42`,
				message: expect.stringContaining("AgentSession.#stopThroughAlias cancels or retires"),
			},
			// A job-ending call on a receiver whose type is of another file, which may be the job manager. (The cache
			// warmer's `cancel`, a type the rule lists as no job manager, stays quiet.)
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:55`,
				message: expect.stringContaining("whose type this rule cannot read (`OwnerJobs`"),
			},
			// `cancelAll` taken off the job manager by a destructuring, then called with `.call`.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:62`,
				message: expect.stringContaining("AgentSession.#stopDestructured cancels or retires"),
			},
			// The job manager reached through a method declared without a return type.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:71`,
				message: expect.stringContaining("AgentSession.#stopThroughUntypedHelper cancels or retires"),
			},
			// The job manager handed to a helper typed with a `Pick` of it (the reader's helper): the helper ends the
			// owner's jobs outside the members the rule reads.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:78`,
				message: expect.stringContaining("`.cancelAll` on the job manager outside AgentSession's members"),
			},
		]);
	});

	it("passes a session whose transitions agree, with disposal the listed exception", async () => {
		expect(await lintFixture("instance-change-ends-jobs", "good")).toEqual([]);
	});
});
