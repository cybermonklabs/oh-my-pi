/**
 * omp/instance-change-ends-jobs (scripts/oxlint/rules/instance-change-ends-jobs.mjs): in AgentSession, a transition
 * that ends the owner's jobs gives the session a new instance, and one that gives it a new instance ends the owner's
 * jobs. Real oxlint over scripts/oxlint/fixtures/instance-change-ends-jobs: each planted disagreement in `bad` is
 * found at its member, and `good`, whose disposal is the listed exception, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SESSION = "packages/coding-agent/src/session/agent-session.ts";

describe("omp/instance-change-ends-jobs", () => {
	it("finds each transition whose instance change and job retirement disagree, and the stale exception", async () => {
		const findings = await lintFixture("instance-change-ends-jobs", "bad");

		expect(findings.map(({ rule, file, line, message }) => ({ rule, at: `${file}:${line}`, message }))).toEqual([
			// Retires the owner's jobs and keeps the instance.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:17`,
				message: expect.stringContaining("AgentSession.#resetSessionContext cancels or retires"),
			},
			// Begins an instance change and leaves the owner's jobs running.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:21`,
				message: expect.stringContaining("AgentSession.#branchFromBtw gives the session a new instance"),
			},
			// The listed disposal now begins an instance change.
			{
				rule: "omp/instance-change-ends-jobs",
				at: `${SESSION}:25`,
				message: expect.stringContaining("#disposeOwnedAsyncJobs, which now gives the session a new instance"),
			},
		]);
	});

	it("passes a session whose transitions agree, with disposal the listed exception", async () => {
		expect(await lintFixture("instance-change-ends-jobs", "good")).toEqual([]);
	});
});
