/**
 * omp/model-route-census (scripts/oxlint/rules/model-route-census.mjs): every route-hook agent (a plain route hook
 * or the session's own) and every writer and reader of `AgentBeforeModelCall` in `packages/<name>/src` is in the
 * census, and the session's agent keeps its return to the requested model. Real oxlint over scripts/oxlint/fixtures/model-route-census: each site
 * planted in `bad` is found at its line, and `good`, which holds the census's sites beside the methods'
 * definitions and the agent's private gate composition, is clean.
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
			// The session's counts hold, but no added gate returns to the requested model.
			"omp/model-route-census packages/coding-agent/src/session/agent-session.ts:1",
			// A new route-hook agent, plain and session (through an optional call).
			"omp/model-route-census packages/coding-agent/src/session/planted-agent.ts:5",
			"omp/model-route-census packages/coding-agent/src/session/planted-agent.ts:6",
			// The advisor adds a gate.
			"omp/model-route-census packages/coding-agent/src/session/session-advisors.ts:8",
			// Route hooks through an optional member and a computed one.
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:5",
			"omp/model-route-census packages/tui/src/planted-member-forms.ts:6",
		]);
	});

	it("passes a tree that holds exactly the census's sites", async () => {
		expect(await lintFixture("model-route-census", "good")).toEqual([]);
	});
});
