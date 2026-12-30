/**
 * omp/instance-change-ends-jobs (scripts/oxlint/rules/instance-change-ends-jobs.mjs): in AgentSession, a transition
 * that ends the owner's jobs gives the session a new instance, and one that gives it a new instance ends the owner's
 * jobs; a transition ends them through a listed job ender or a job-ending call on a job writer field (`#jobEnder`,
 * `#ownedAsyncJobManager`). The full managers reach the file only through those fields: a full key read off another
 * object, the getter read inside the class, and the process-wide manager outside its listed member are reported. Real
 * oxlint over scripts/oxlint/fixtures/instance-change-ends-jobs: each planted disagreement in `bad` is found at its
 * line, and `good`, whose disposal is the listed exception and whose constructor assigns its config's managers whole,
 * is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture, lintFixtureAsTsPrivate } from "./oxlint";

const SESSION = "packages/coding-agent/src/session/agent-session.ts";

describe("omp/instance-change-ends-jobs", () => {
	it("finds each transition whose instance change and job retirement disagree, each full manager read, and the stale lists", async () => {
		const findings = await lintFixture("instance-change-ends-jobs", "bad");

		// Each finding's place, and the words in its message that name what broke there.
		const expected: Array<[string, string]> = [
			// The listed disposal no longer reads the process-wide manager.
			[`${SESSION}:1`, "PROCESS_MANAGER_MEMBERS lists AgentSession.#disposeOwnedAsyncJobs"],
			// The constructor reads its config's managers other than as the whole right side of a field's assignment:
			// a call on one, and a destructuring.
			[`${SESSION}:29`, "`config.sessionManager` reads `sessionManager` off an object other than `this`"],
			[`${SESSION}:30`, "`{ ownedAsyncJobManager } = config` reads `ownedAsyncJobManager`"],
			// A listed job ender that no longer ends a job on the job manager.
			[`${SESSION}:44`, "OWNER_JOB_ENDERS lists AgentSession.#retireOwnAsyncWork"],
			// Retires the owner's jobs and keeps the instance.
			[`${SESSION}:53`, "AgentSession.#resetSessionContext cancels or retires"],
			// Begins an instance change and leaves the owner's jobs running.
			[`${SESSION}:57`, "AgentSession.#branchFromBtw gives the session a new instance"],
			// The listed disposal now begins an instance change.
			[`${SESSION}:61`, "#disposeOwnedAsyncJobs, which now gives the session a new instance"],
			// Ends the owner's jobs on a job writer field and keeps the instance: called, destructured, and the owned
			// manager disposed. (The same call on the view, at :81, stays quiet: check:types holds it.)
			[`${SESSION}:66`, "AgentSession.#stopOwnJobs cancels or retires"],
			[`${SESSION}:70`, "AgentSession.#stopDestructured cancels or retires"],
			[`${SESSION}:75`, "AgentSession.#closeOwned cancels or retires"],
			// Another session's getter, the config destructured, the getter inside the class, and the process-wide
			// manager outside its listed member.
			[`${SESSION}:86`, "`other.asyncJobManager` reads `asyncJobManager` off an object other than `this`"],
			[`${SESSION}:87`, "`{ asyncJobManager } = config` reads `asyncJobManager`"],
			[`${SESSION}:89`, "`this.asyncJobManager` reads the getter that returns the full job manager"],
			[`${SESSION}:90`, "`AsyncJobManager` is read as a value in AgentSession.#adoptJobsOf"],
		];
		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual(
			expected.map(([at]) => `omp/instance-change-ends-jobs ${at}`),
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

	it("passes a session whose transitions agree, with disposal the listed exception", async () => {
		expect(await lintFixture("instance-change-ends-jobs", "good")).toEqual([]);
	});

	it("finds the same in each tree when its classes write their private members TypeScript's `private name`", async () => {
		for (const tree of ["bad", "good"]) {
			const { findings, rewritten } = await lintFixtureAsTsPrivate("instance-change-ends-jobs", tree);
			expect({ tree, rewritten: rewritten > 0, findings }).toEqual({
				tree,
				rewritten: true,
				findings: await lintFixture("instance-change-ends-jobs", tree),
			});
		}
	});
});
