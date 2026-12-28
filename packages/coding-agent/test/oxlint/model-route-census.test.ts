/**
 * omp/model-route-census (scripts/oxlint/rules/model-route-census.mjs): every route-hook agent and every writer
 * and reader of `AgentBeforeModelCall` in `packages/<name>/src` is in the census, and the session's agent keeps
 * its return to the requested model. Real oxlint over scripts/oxlint/fixtures/model-route-census: each site
 * planted in `bad` is found at its line; each tree whose return gate does not return the stop it gets, is added
 * to another agent or is bound and never called, is found; a `return` in a `finally` block of the gate's callback,
 * a `break` or `continue` there whose target lies outside the block, and a return of the stop inside a `try` that
 * has a `finally`, is found at its line; and `good` and the trees that hold the census's sites with the gate in one
 * of its accepted forms (beside the methods' definitions and the agent's private gate composition) are clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const STOP_IN_TRY =
	"The stop `this.#returnToRequestedModel(` gave this `this.agent.addBeforeModelCall(` gate's callback is returned inside a `try` that has a `finally`";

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
		["dropped-stop", "calls the return to the requested model and drops its stop"],
		["stop-reassigned", "binds the stop with `let`, assigns it again and returns what is left"],
		["stop-let", "returns the stop through a `let`, which the rule does not read as the stop"],
		["stop-const-reassigned", "binds the stop with `const`, assigns it again and returns it"],
		["stop-shadowed", "binds the stop, then returns another binding of the same name"],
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

	it("finds a `return` in a `finally` block of the return gate's callback, which replaces the stop (finally-return)", async () => {
		const findings = await lintFixture("model-route-census", "finally-return");

		expect(
			findings.map(({ rule, file, line, message }) => `${rule} ${file}:${line} ${message.split(":")[0]}`),
		).toEqual([
			// The stop's own return, inside the `try` whose `finally` replaces it.
			`omp/model-route-census packages/coding-agent/src/session/agent-session.ts:16 ${STOP_IN_TRY}`,
			"omp/model-route-census packages/coding-agent/src/session/agent-session.ts:18 A `return` inside a `finally` block of a `this.agent.addBeforeModelCall(` gate's callback",
		]);
	});

	it("finds each `break` or `continue` that leaves a `finally` block of the return gate's callback, which cancels the stop (finally-jump)", async () => {
		const findings = await lintFixture("model-route-census", "finally-jump");

		expect(
			findings.map(({ rule, file, line, message }) => `${rule} ${file}:${line} ${message.split(":")[0]}`),
		).toEqual(
			// A labeled `break`, a `continue` and a `break` of a loop around the `try`, a `break` of a `switch` around it,
			// each after the stop's own return inside that `try`.
			[19, 25, 32, 40].flatMap((line, i) => [
				`omp/model-route-census packages/coding-agent/src/session/agent-session.ts:${line - 2} ${STOP_IN_TRY}`,
				`omp/model-route-census packages/coding-agent/src/session/agent-session.ts:${line} A \`${i === 1 ? "continue" : "break"}\` inside a \`finally\` block of a \`this.agent.addBeforeModelCall(\` gate's callback whose target lies outside the block`,
			]),
		);
	});

	it("finds each return of the stop inside a `try` that has a `finally`, which a throw out of the `finally` replaces (stop-in-try)", async () => {
		const findings = await lintFixture("model-route-census", "stop-in-try");

		expect(
			findings.map(({ rule, file, line, message }) => `${rule} ${file}:${line} ${message.split(":")[0]}`),
		).toEqual(
			// A `throw` in an inner `finally`, caught by the callback's own `catch` (round 5's reader row); an awaited
			// rejection there; a `throw` caught inside the `finally`; a jump inside the `finally`; the stop returned
			// from a `catch` whose `try` has a `finally`.
			[20, 29, 37, 45, 55].map(
				line => `omp/model-route-census packages/coding-agent/src/session/agent-session.ts:${line} ${STOP_IN_TRY}`,
			),
		);
	});

	// The gate's accepted forms: its expression body (`good`), a `return await` of the call, a `const` bound to it,
	// the gate added through `.call`, `.apply` and `.bind` (called on the spot) with the session's agent as `this`, and
	// cleanup in a `try` before the stop's return, its `finally` block one that nothing of a gate's callback leaves: a
	// function's own `return` inside the gate's, jumps whose targets lie inside the block, a gate added in another
	// function's `finally` block, and a method that is no gate.
	for (const tree of [
		"good",
		"stop-returned",
		"stop-bound",
		"gate-call",
		"gate-apply",
		"gate-bind",
		"finally-nested",
	]) {
		it(`passes ${tree}, a tree that holds exactly the census's sites`, async () => {
			expect(await lintFixture("model-route-census", tree)).toEqual([]);
		});
	}
});
