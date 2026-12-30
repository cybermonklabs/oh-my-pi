/**
 * omp/agent-selection-writes (scripts/oxlint/rules/agent-selection-writes.mjs): the agent's route, effort and context
 * (`.agent.setModel/replaceMessages/setThinkingLevel/installPrepared`, `.installPrepared` on any receiver, and
 * assignments to `.state.model/messages/thinkingLevel`) are written in coding-agent's sources only by the selection
 * module and the listed holders. Real oxlint over scripts/oxlint/fixtures/agent-selection-writes: each form planted in
 * `bad` is found at its line, a holder's write beyond its count and a count short of the table are found, and `good`
 * (the holders' exact writes, the selection module's own writes, the documented blind spots, another package) is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const RULE = "omp/agent-selection-writes";
const PLANTED = "packages/coding-agent/src/session/planted-writes.ts";

describe("omp/agent-selection-writes", () => {
	it("finds each planted write: every form, beyond a holder's count, short of it, and under an unlisted owner", async () => {
		const findings = await lintFixture("agent-selection-writes", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// A fourth context write in #applyFrame, whose holder entry lists three.
			`${RULE} packages/coding-agent/src/collab/guest.ts:22`,
			// The agent's methods: plain, through `?.` (on the agent and on its owner), string and template keys, a
			// computed owner, `.call`, `.apply`, `.bind`, a receiver in `as T`, a callee in `satisfies T`, a comma
			// expression.
			...[22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33].map(line => `${RULE} ${PLANTED}:${line}`),
			// `.installPrepared(` on a receiver that is no agent, and through `.call`.
			...[34, 35].map(line => `${RULE} ${PLANTED}:${line}`),
			// Assignments to the state's fields: plain, a string key, `??=`, `||=`, a state in `as T`, the agent's state,
			// through `!`.
			...[36, 37, 38, 39, 40, 41, 42].map(line => `${RULE} ${PLANTED}:${line}`),
			// The retune's effort write is gone (short of the table, reported at the file's first line), and a member the
			// table does not list writes a route.
			`${RULE} packages/coding-agent/src/session/session-advisors.ts:1`,
			`${RULE} packages/coding-agent/src/session/session-advisors.ts:31`,
		]);
	});

	it("passes the holders' exact writes, the selection module, the documented blind spots and another package", async () => {
		expect(await lintFixture("agent-selection-writes", "good")).toEqual([]);
	});
});
