/**
 * The rows of LINUX-2309's no_route finding (INFRA-6536's architect, comment 8d71b9bb; the decision, comment
 * c4f901c8): a refusal of a run's route gives one result whichever check refuses it. The usage check before the run
 * under the `fail-closed` reserve policy, and the run's route hook after a `before_agent_start` handler switched the
 * model, each end the turn as a run no route may serve ends: the run records the prompt (in the state and the session
 * file), its `agent_end` carries the stop `no_route` (not retryable, naming the requested model, with no deadline),
 * the `model-router` notice gives the stop's reason, and nothing is sent. `prompt()` resolves, and the RPC `prompt`
 * command reports the stop. At 54e755b0 the usage check's refusal rejects `prompt()` before any run starts, keeps
 * nothing, sets no route stop and sends no notice; the route hook's refusal gives this result there too.
 */
import { describe, expect, it, vi } from "bun:test";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	lastRouteStopOf,
	type RouteStopShape,
	reopen,
	routesOf,
	rpcPrompt,
	SOL_ROUTE,
	settle,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round11-no-route" });

const FAIL_CLOSED = {
	"retry.usageAwareFallback": true,
	"retry.usageReservePolicy": "fail-closed",
	"retry.modelFallback": true,
	"retry.fallbackChains": {},
};
const PROMPT = "Refused before any request";
const CALLERS = ["prompt()", "RPC prompt"] as const;
type Caller = (typeof CALLERS)[number];
type RefusingPath = "usage check" | "route hook after a switch";

/** What the caller and the session show once a refused turn settled. */
interface RefusedTurn {
	/** `prompt()`'s settlement, or the RPC command's `prompt_result`. */
	outcome: { value?: boolean; error?: unknown } | RpcPromptResultFrame;
	/** Whether the `before_agent_start` handler moved the turn to Sol. */
	switched: boolean;
	requests: string[];
	calls: string[];
	starts: number;
	stops: Array<RouteStopShape | undefined>;
	stop: RouteStopShape | undefined;
	notices: Array<{ level: string; message: string }>;
	/** The prompt is a user message of the session's state. */
	kept: boolean;
	/** The prompt is in the session file, read back as a resume reads it. */
	storedInFile: boolean;
}

/** Sol's plan is at its reserve, and every other plan is healthy. */
function solAtReserve(): void {
	vi.spyOn(rows.authStorage.health, "model").mockImplementation(async provider => {
		const state = provider === "openai" ? "reserve" : "healthy";
		return { state, accounts: [{ credentialId: 1, credentialType: "oauth", selected: true, state }] };
	});
}

/**
 * One turn the fail-closed policy refuses, sent by `caller`: on a session that serves Sol itself (the usage check
 * before the run refuses it), or on a session on healthy Opus whose `before_agent_start` handler moves the turn to Sol
 * (the run's route hook refuses it).
 */
async function refusedTurn(path: RefusingPath, caller: Caller): Promise<RefusedTurn> {
	const dir = TempDir.createSync("@pi-model-route-rows-r11-");
	rows.onCleanup(() => dir.removeSync());
	const sessionManager = SessionManager.create(dir.path(), dir.path());
	let switched = false;
	const switchToSol: ExtensionFactory = pi => {
		pi.on("before_agent_start", async () => {
			if (switched) return;
			switched = true;
			await pi.setModel(rows.sol);
		});
	};
	const { live, requests, calls, stops } = await rows.start(
		path === "usage check"
			? { model: rows.sol, sessionManager }
			: { model: rows.opus, sessionManager, extensions: [switchToSol] },
		FAIL_CLOSED,
	);
	await initializeExtensions(live, {
		mode: "rpc",
		drainSends: false,
		reportSendError: () => {},
		reportRuntimeError: () => {},
	});
	const notices: RefusedTurn["notices"] = [];
	let starts = 0;
	live.subscribe(event => {
		if (event.type === "agent_start") starts++;
		if (event.type === "notice" && event.source === "model-router") {
			notices.push({ level: event.level, message: event.message });
		}
	});

	const outcome = caller === "prompt()" ? await settle(live.prompt(PROMPT)) : await rpcPrompt(live, PROMPT);
	await live.waitForIdle();

	const stored = (await reopen(sessionManager)).buildSessionContext().messages;
	return {
		outcome,
		switched,
		requests: routesOf(requests),
		calls,
		starts,
		stops,
		stop: lastRouteStopOf(live),
		notices,
		kept: live.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes(PROMPT)),
		storedInFile: JSON.stringify(stored).includes(PROMPT),
	};
}

/** The route hook's result for a refused turn: each caller reads one `no_route` stop naming `route`. */
function expectRouteHookResult(seen: RefusedTurn, caller: Caller, route: string): void {
	const stop = { code: "no_route", retryable: false, route, retryAtMs: undefined, reason: expect.any(String) };
	expect({ caller, ...seen }).toEqual({
		caller,
		switched: expect.any(Boolean),
		outcome:
			caller === "prompt()"
				? { value: true }
				: {
						type: "prompt_result",
						id: "route-rows",
						agentInvoked: true,
						status: "error",
						sessionSettled: expect.any(Boolean),
						error: { message: expect.any(String), retryable: false, code: "no_route", route },
					},
		requests: [],
		calls: [],
		starts: 1,
		stops: [stop],
		stop,
		notices: [{ level: "error", message: expect.any(String) }],
		kept: true,
		storedInFile: true,
	});
	// The notice, and the RPC error, give the stop's own reason.
	expect(seen.notices[0]?.message).toBe(String(seen.stop?.reason));
	if ("type" in seen.outcome) expect(seen.outcome.error?.message).toBe(seen.stop?.reason);
}

describe("c-member-tests rows: the no_route refusal of a run (LINUX-2309, finding 8d71b9bb)", () => {
	it("no_route, the usage check before the run: on Sol at its reserve under the fail-closed policy, prompt() resolves and the RPC prompt command reports no_route naming Sol, not retryable, with no deadline; the run keeps the prompt in the state and the session file, ends with that route stop and the model-router notice, and sends nothing", async () => {
		solAtReserve();
		for (const caller of CALLERS) {
			expectRouteHookResult(await refusedTurn("usage check", caller), caller, SOL_ROUTE);
		}
	});

	it("no_route, the route hook after a before_agent_start switch: a handler that moves a turn on healthy Opus to Sol at its reserve under the fail-closed policy gets the same result: prompt() resolves and the RPC prompt command reports no_route naming Sol; the prompt is kept, the route stop and the notice are set, and nothing is sent", async () => {
		solAtReserve();
		for (const caller of CALLERS) {
			const seen = await refusedTurn("route hook after a switch", caller);
			expect(seen.switched).toBe(true);
			expectRouteHookResult(seen, caller, SOL_ROUTE);
		}
	});
});
