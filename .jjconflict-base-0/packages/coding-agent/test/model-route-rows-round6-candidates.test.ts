/**
 * The rows of LINUX-2309's `c-member-tests` for the sixth review of the member (9aa51ddd, comment 95153588) that
 * concern a session's candidates: the candidates a list gives the requested model belong to the session that was
 * given the list (finding 4), a session switch takes the destination transcript's candidates and cooldowns and a
 * rolled-back one keeps the source's (finding 7), a warm revive keeps a parked task's candidates (finding 9), and a
 * worker's handle reports the requested model and the serving route apart (the review's note on writers). Each row
 * runs through a production entry point and fails at 9aa51ddd for its finding's reason.
 */
import { describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { installPeerBridge, peerAgentSession } from "@oh-my-pi/pi-coding-agent/thread/peer-agent-session";
import { RemoteAgentSession, SessionHostClient } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import {
	readSessionFields,
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionHostProtocol,
} from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { captureSessionState } from "@oh-my-pi/pi-coding-agent/thread/session-publisher";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	requestedOf,
	routeOf,
	routesOf,
	SOL_ROUTE,
	settle,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { fixtureAgent, openReviveEnv, SPAWN_MODEL, taskSpawn } from "./task/revive-harness";

const ROWS_SOURCE = "model-route-rows-round6-candidates";
const rows = useRouteRows({ name: ROWS_SOURCE });

const MINI_ROUTE = "openai/gpt-4o-mini";
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

const routeOrUndefined = (model: Model | undefined) => model && routeOf(model);
const requestedRoute = (live: AgentSession) => routeOrUndefined(requestedOf(live));

/** The file `sessionManager` writes, once its entries are on disk. */
async function savedFile(sessionManager: SessionManager): Promise<string> {
	await sessionManager.flush();
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	return file;
}

/** A file-backed session manager in `dir`, whose working directory is `dir` (every transcript of a row shares it). */
function fileSession(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.path());
}

/** A session on Sol whose chain names Opus, after Sol failed once and the turn went on on Opus. */
async function afterSolFailed() {
	const session = rows.session({
		model: rows.sol,
		chains: SOL_TO_OPUS,
		maxRetries: 0,
		answer: (model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? OVERLOADED : OK),
	});
	await turn(session.live, "Fail on Sol");
	expect(routesOf(session.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
	return session;
}

describe("c-member-tests rows: review round 6 of the member (9aa51ddd, 95153588), a session's candidates", () => {
	it("round 6, finding 4 (keep each sdk session's candidate list separate): two sessions started on one Settings object, given [A, B] and then [A, C], keep their own candidates: while A cools, the first serves on B and the second on C", async () => {
		const shared = Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 1 });
		const first = await rows.start({ modelPattern: `${OPUS_ROUTE},${SOL_ROUTE}`, settings: shared });
		const second = await rows.start({ modelPattern: `${OPUS_ROUTE},${MINI_ROUTE}`, settings: shared });
		rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + HOUR_MS, "error: 503 Service Unavailable");

		await turn(first.live, "A cools: the first session's list");
		await turn(second.live, "A cools: the second session's list");

		expect({ first: routesOf(first.requests), second: routesOf(second.requests) }).toEqual({
			first: [SOL_ROUTE],
			second: [MINI_ROUTE],
		});
		expect(requestedRoute(first.live)).toBe(OPUS_ROUTE);
		expect(requestedRoute(second.live)).toBe(OPUS_ROUTE);
	});

	describe("round 6, finding 7 (restore the destination transcript when switching sessions)", () => {
		it("a process started on X that switches into Y, saved on [keyless A, working B], asks for A and serves Y's next turn on B", async () => {
			rows.authStorage.keys.removeRuntime("anthropic");
			const dir = TempDir.createSync("@pi-model-route-rows-r6f7a-");
			rows.onCleanup(() => dir.removeSync());
			const y = await rows.start({ modelPattern: `${OPUS_ROUTE},${SOL_ROUTE}`, sessionManager: fileSession(dir) });
			await turn(y.live, "Y's first turn");
			expect(routesOf(y.requests)).toEqual([SOL_ROUTE]);
			const yFile = await savedFile(y.sessionManager);
			const x = await rows.start({ model: rows.model("openai", "gpt-4o-mini"), sessionManager: fileSession(dir) });

			const switched = await settle(x.live.switchSession(yFile));
			expect(switched.error).toBeUndefined();
			expect(switched.value).toBe(true);
			await turn(x.live, "Y's turn in the process started on X");

			expect(routesOf(x.requests)).toEqual([SOL_ROUTE]);
			expect(requestedRoute(x.live)).toBe(OPUS_ROUTE);
		});

		it("a process started on X that switches into Y sends nothing to the route Y recorded a cooldown for before that cooldown's end", async () => {
			const dir = TempDir.createSync("@pi-model-route-rows-r6f7b-");
			rows.onCleanup(() => dir.removeSync());
			const chains = { "retry.maxRetries": 0, "retry.modelFallback": true, "retry.fallbackChains": SOL_TO_OPUS };
			const y = await rows.start({ model: rows.sol, sessionManager: fileSession(dir) }, chains, (model, attempt) =>
				routeOf(model) === SOL_ROUTE && attempt === 1 ? OVERLOADED : OK,
			);
			await turn(y.live, "Sol fails on Y");
			expect(routesOf(y.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
			const recordedEnd = rows.coolingUntil(SOL_ROUTE);
			if (recordedEnd === undefined) throw new Error("Expected Y to record Sol's cooldown");
			const yFile = await savedFile(y.sessionManager);
			// A new process: its registry knows no cooldown; only Y's transcript records Sol's.
			rows.registry.clearSuppressedSelectors();
			const x = await rows.start(
				{ model: rows.model("openai", "gpt-4o-mini"), sessionManager: fileSession(dir) },
				chains,
			);

			const switched = await settle(x.live.switchSession(yFile));
			expect(switched.error).toBeUndefined();
			await turn(x.live, "Y's turn before Sol's recorded cooldown ends");

			expect(routesOf(x.requests)).toEqual([OPUS_ROUTE]);
			expect(x.requests[0]!.at).toBeLessThan(recordedEnd);
			expect(rows.coolingUntil(SOL_ROUTE)).toBe(recordedEnd);
		});

		it("a switch into Y that rolls back after taking Y's model leaves X's requested model and candidates: X's next turn asks for A and goes to B while A cools", async () => {
			const dir = TempDir.createSync("@pi-model-route-rows-r6f7c-");
			rows.onCleanup(() => dir.removeSync());
			rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + HOUR_MS, "error: 503 Service Unavailable");
			const x = await rows.start({ modelPattern: `${OPUS_ROUTE},${SOL_ROUTE}`, sessionManager: fileSession(dir) });
			await turn(x.live, "X's turn while A cools");
			expect(routesOf(x.requests)).toEqual([SOL_ROUTE]);
			x.requests.length = 0;
			const y = await rows.start({ model: rows.model("openai", "gpt-4o-mini"), sessionManager: fileSession(dir) });
			await turn(y.live, "Y's turn");
			const yFile = await savedFile(y.sessionManager);
			// The switch fails after it installed Y's model: the rolled-back switch tests use the same step.
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				throw new Error("forced switch failure");
			});

			const switched = await settle(x.live.switchSession(yFile));
			expect(String(switched.error)).toContain("forced switch failure");
			await turn(x.live, "X's turn after the rolled-back switch");

			expect({ routes: routesOf(x.requests), requested: requestedRoute(x.live) }).toEqual({
				routes: [SOL_ROUTE],
				requested: OPUS_ROUTE,
			});
		});
	});

	it("round 6, note on writers (worker handles expose the requested model and the serving route): handles of a session that asks for Sol while Opus serves it report Sol as requested and Opus as serving, on main's mirror of a worker and on a worker's peer handle", async () => {
		const { live } = await afterSolFailed();
		expect({ requested: requestedRoute(live), serving: routeOrUndefined(live.model) }).toEqual({
			requested: SOL_ROUTE,
			serving: OPUS_ROUTE,
		});
		// Main's mirror of a worker-homed session, built from the state the worker's publisher captures.
		const noHost = {
			id: 1,
			call: () => Promise.reject(new Error("no worker behind this mirror")),
			callSync: () => {
				throw new Error("no worker behind this mirror");
			},
			notify: () => {},
		} as unknown as RemoteObject<SessionHostProtocol>;
		const mirror = new RemoteAgentSession({
			key: "r6-candidates-mirror",
			home: "w1",
			agentId: "Mirrored",
			host: new SessionHostClient(noHost),
			state: structuredClone(captureSessionState(live)),
			messages: [],
		});
		// A worker's handle of a session homed on main, reading its fields through main's bridge.
		const bridge = {
			id: 2,
			call: () => Promise.reject(new Error("only reads reach this bridge")),
			callSync: (method: string, _session: unknown, fields: Parameters<typeof readSessionFields>[1]) => {
				if (method !== "read") throw new Error(`only reads reach this bridge, not ${method}`);
				return structuredClone(readSessionFields(live, fields));
			},
			notify: () => {},
		} as unknown as RemoteObject<SessionBridgeProtocol>;
		installPeerBridge(new SessionBridgeClient(bridge));
		rows.onCleanup(() => installPeerBridge(undefined as unknown as SessionBridgeClient));
		const peer = peerAgentSession("r6-candidates-peer", "main");

		expect({
			mirror: { requested: routeOrUndefined(mirror.requestedModel), serving: routeOrUndefined(mirror.model) },
			peer: { requested: routeOrUndefined(peer.requestedModel), serving: routeOrUndefined(peer.model) },
		}).toEqual({
			mirror: { requested: SOL_ROUTE, serving: OPUS_ROUTE },
			peer: { requested: SOL_ROUTE, serving: OPUS_ROUTE },
		});
	});

	// Last in the file: the revive harness registers the mock API under its own source and removes it on close.
	it("round 6, finding 9 (preserve a parked task's candidates on revival): a task on keyless A with an empty own chain, which served on its keyed parent's B before parking, serves on B again after a warm revive", async () => {
		const keylessA = "keyless-a/route-a";
		const id = "ParkedOnB";
		const env = await openReviveEnv({
			"task.namedModelFallback": true,
			"retry.modelFallback": true,
			"retry.fallbackChains": { [keylessA]: [] },
		});
		try {
			env.addModel("route-a", { provider: "keyless-a" });
			env.authStorage.keys.removeRuntime("keyless-a");
			const root = env.createLiveParent();
			env.installColdReviver(root);
			const spawn = await runSubprocess(
				taskSpawn(env, root.toolSession, id, { modelOverride: keylessA, parentActiveModelPattern: SPAWN_MODEL }),
			);
			const spawnModels = [...new Set(env.requests.map(request => request.model))];
			expect({ exitCode: spawn.exitCode, error: spawn.error, models: spawnModels }).toEqual({
				exitCode: 0,
				error: undefined,
				models: [SPAWN_MODEL],
			});
			await env.park(id);
			const before = env.requests.length;

			const warm = await runSubagentFollowUpTurn({
				id,
				agent: fixtureAgent(),
				message: "Report one more row.",
				structured: false,
				storeMaskCwd: env.cwd,
			});

			const warmModels = env.requests.slice(before).map(request => request.model);
			expect({ exitCode: warm.exitCode, error: warm.error, models: [...new Set(warmModels)] }).toEqual({
				exitCode: 0,
				error: undefined,
				models: [SPAWN_MODEL],
			});
		} finally {
			await env.close();
			registerMockApi(`test/${ROWS_SOURCE}`);
		}
	}, 60_000);
});
