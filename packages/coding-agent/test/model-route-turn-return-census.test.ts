/**
 * INFRA-1824's census (`c-agents`; the plan's `t-member` census table): every agent with a route hook and every writer
 * and reader of `AgentBeforeModelCall` in `packages/<name>/src`, each with how the return to the requested model reaches
 * it. A new route-hook agent, gate writer or gate reader fails this test until it is added to the table with its return
 * gate (or a reason it has none). The gate composition's behavior (each gate receives the call's turn-boundary flag) is
 * held by `packages/agent/test/agent-loop.test.ts`; this test holds the sites.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO = path.resolve(import.meta.dir, "../../..");

/** Each `packages/<name>/src` file (relative to the repository) whose text matches `pattern`, with its match count. */
function sites(pattern: RegExp): Record<string, number> {
	const found: Record<string, number> = {};
	for (const file of new Bun.Glob("packages/*/src/**/*.{ts,tsx}").scanSync({ cwd: REPO })) {
		const count = fs.readFileSync(path.join(REPO, file), "utf8").match(pattern)?.length ?? 0;
		if (count > 0) found[file] = count;
	}
	return found;
}

const read = (file: string): string => fs.readFileSync(path.join(REPO, file), "utf8");

describe("INFRA-1824 census: route-hook agents and the pre-model-call gate", () => {
	it("every agent with a route hook has the return gate, except the autolearn capture turn", () => {
		// `setRouteHook(` calls; the method's own definition (`setRouteHook(hook:`) is no call.
		expect(sites(/\.setRouteHook\((?!hook:)/g)).toEqual({
			// The session's route hook, and its removal at dispose: every session, task subagents included.
			"packages/coding-agent/src/session/agent-session.ts": 2,
			// Each advisor's agent.
			"packages/coding-agent/src/session/session-advisors.ts": 1,
			// The autolearn capture turn: a short side run whose tools refuse; it starts on the route its hook chooses.
			"packages/coding-agent/src/sdk.ts": 1,
		});
		expect({
			session: /this\.agent\.addBeforeModelCall\([^;]*#returnToRequestedModel\(/s.test(
				read("packages/coding-agent/src/session/agent-session.ts"),
			),
			advisor: /advisorAgent\.addBeforeModelCall\([^;]*#returnAdvisorToRequestedModel\(/s.test(
				read("packages/coding-agent/src/session/session-advisors.ts"),
			),
			captureTurnHasNoGate: !/addBeforeModelCall\(/.test(read("packages/coding-agent/src/sdk.ts")),
		}).toEqual({ session: true, advisor: true, captureTurnHasNoGate: true });
	});

	it("lists every writer and the one reader of AgentBeforeModelCall, and the composition passes the call's turn-boundary flag to each gate", () => {
		// The host's single gate: no caller in the packages' sources.
		expect(sites(/\.setBeforeModelCall\(/g)).toEqual({});
		// Added gates: the session's cost cap and its return to the requested model, and each advisor's return.
		expect(sites(/\.addBeforeModelCall\(/g)).toEqual({
			"packages/coding-agent/src/session/agent-session.ts": 2,
			"packages/coding-agent/src/session/session-advisors.ts": 1,
		});
		// The one reader: the loop's call before each provider request, with the call's model and turn-boundary flag.
		expect(sites(/config\.beforeModelCall\?\.\(/g)).toEqual({ "packages/agent/src/agent-loop.ts": 1 });
		const agent = read("packages/agent/src/agent.ts");
		expect({
			readerPassesTheCall:
				/config\.beforeModelCall\?\.\(preparedProviderCall\.context, signal, \{[^}]*turnBoundary[^}]*\}\)/s.test(
					read("packages/agent/src/agent-loop.ts"),
				),
			// The composition: the host gate, then each added gate, each given the call.
			hostGateGetsTheCall: /this\.#beforeModelCall\?\.\(context, signal, call\)/.test(agent),
			addedGatesGetTheCall: /callback\(context, signal, call\)/.test(agent),
		}).toEqual({ readerPassesTheCall: true, hostGateGetsTheCall: true, addedGatesGetTheCall: true });
	});
});
