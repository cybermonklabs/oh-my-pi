/**
 * omp/model-route-census (scripts/oxlint/rules/model-route-census.mjs): every route-hook agent and every writer
 * and reader of `AgentBeforeModelCall` in `packages/<name>/src` is in the census, and the session's agent keeps
 * its return to the requested model. Real oxlint over scripts/oxlint/fixtures/model-route-census: each site
 * planted in `bad` is found at its line; `dropped-stop`, whose gate calls the return and drops the stop it gives,
 * is found; and `good`, `stop-returned` and `stop-bound`, which hold the census's sites with the gate's three
 * accepted forms (beside the methods' definitions and the agent's private gate composition), are clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

describe("omp/model-route-census", () => {
	it("finds each planted site: unlisted, beyond the census, short of it, and a session with no return gate", async () => {
		const findings = await lintFixture("model-route-census", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// The loop's one reader is gone.
			"omp/model-route-census packages/agent/src/agent-loop.ts:1",
			// A second reader, an optional call.
			"omp/model-route-census packages/agent/src/planted-reader.ts:4",
			// A caller of the host's single gate.
			"omp/model-route-census packages/ai/src/planted-host-gate.ts:4",
			// A second route hook where the census lists one.
			"omp/model-route-census packages/coding-agent/src/sdk.ts:6",
			// The session's counts hold, but no added gate returns to the requested model.
			"omp/model-route-census packages/coding-agent/src/session/agent-session.ts:1",
			// A new route-hook agent.
			"omp/model-route-census packages/coding-agent/src/session/planted-agent.ts:4",
			// The advisor adds a gate.
			"omp/model-route-census packages/coding-agent/src/session/session-advisors.ts:8",
			// Route hooks through an optional member, a computed one, `.call`, `.apply` and `.bind`.
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:6",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:7",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:8",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:9",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:10",
		]);
	});

	it("finds a session whose return gate calls the return to the requested model and drops its stop", async () => {
		const findings = await lintFixture("model-route-census", "dropped-stop");
		const found = findings.map(({ rule, file, line, message }) => `${rule} ${file}:${line} ${message.split(":")[0]}`);

		expect(found).toEqual([
			"omp/model-route-census packages/coding-agent/src/session/agent-session.ts:1 The session's agent has no return to the requested model",
		]);
	});

	// The gate's three forms: its expression body (`good`), a `return await` of the call, and a variable bound to it.
	for (const tree of ["good", "stop-returned", "stop-bound"]) {
		it(`passes ${tree}, a tree that holds exactly the census's sites`, async () => {
			expect(await lintFixture("model-route-census", tree)).toEqual([]);
		});
	}
});
