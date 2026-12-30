/**
 * omp/model-route-census (scripts/oxlint/rules/model-route-census.mjs): every route-hook agent (a plain route hook
 * or the session's own) and every writer and reader of `AgentBeforeModelCall` in `packages/<name>/src` is in the
 * census, and the session's agent keeps its return to the requested model. Real oxlint over
 * scripts/oxlint/fixtures/model-route-census: each site planted in `bad` is found at its line; each tree whose return
 * gate does not call the return in its callback's own body, is added to another agent or is bound and never called,
 * is found; and `good` and the trees that hold the census's sites with the gate in one of its accepted forms are
 * clean. What the callback returns is not read: the agent loop takes the stop the return holds on the call
 * (packages/agent/test/agent-loop.test.ts).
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
			// A second route hook where the census lists one, and a session route hook it does not list.
			"omp/model-route-census packages/coding-agent/src/sdk.ts:7",
			"omp/model-route-census packages/coding-agent/src/sdk.ts:8",
			// The session's counts hold, but no added gate calls the return to the requested model.
			"omp/model-route-census packages/coding-agent/src/session/agent-session.ts:1",
			// A new route-hook agent, plain and session (through an optional call).
			"omp/model-route-census packages/coding-agent/src/session/planted-agent.ts:5",
			"omp/model-route-census packages/coding-agent/src/session/planted-agent.ts:6",
			// The advisor adds a gate.
			"omp/model-route-census packages/coding-agent/src/session/session-advisors.ts:8",
			// Route hooks through an optional member, a computed one, `.call`, `.apply` and `.bind`, a callee wrapped in
			// `!`, `as T` and a comma expression, a template key, and `.call` and `.bind` after a comma expression.
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:6",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:7",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:8",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:9",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:10",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:11",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:12",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:13",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:14",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:15",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:16",
		]);
	});

	// Each tree keeps the census's counts; its return gate fails in one way.
	for (const [tree, how] of [
		["gate-nested-call", "calls the return only in a function nested in its callback, which runs after the gate"],
		["gate-other-receiver", "is added through `.call` to another agent"],
		["gate-bind-uncalled", "is bound through `.bind` and handed on uncalled, so it is never added"],
	]) {
		it(`finds a session whose return gate ${how} (${tree})`, async () => {
			const findings = await lintFixture("model-route-census", tree);
			const found = findings.map(
				({ rule, file, line, message }) => `${rule} ${file}:${line} ${message.split(":")[0]}`,
			);

			expect(found).toEqual([
				"omp/model-route-census packages/coding-agent/src/session/agent-session.ts:1 The session's agent has no return to the requested model",
			]);
		});
	}

	// The gate's accepted forms: its expression body (`good`), a `const` bound to the call and returned, a callback
	// that calls it and drops what it answers, and the gate added through `.call`, `.apply` and `.bind` (called on the
	// spot) with the session's agent as `this`.
	for (const tree of ["good", "stop-bound", "dropped-stop", "gate-call", "gate-apply", "gate-bind"]) {
		it(`passes ${tree}, a tree that holds exactly the census's sites`, async () => {
			expect(await lintFixture("model-route-census", tree)).toEqual([]);
		});
	}
});
