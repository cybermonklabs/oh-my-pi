/**
 * The transcript's record of the router's moves: each move onto a fallback writes a `model_change` flagged
 * `resolvedModelIsFallback` under the fallback role with its cause (`fallback: { from, trigger, reason }`), and a
 * run back on the requested model writes an unflagged entry under the same role, marked `fallbackReturn`. A restore
 * passes over both and nothing else, so a session that moved to a fallback and stopped resumes on its requested
 * model (a configured one or a session-local pick) at its thinking level, while a context promotion, which writes
 * the fallback role unflagged and unmarked, still restores the default as before.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter, type RouteCandidate } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { formatRetryFallbackSelector } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { EPHEMERAL_MODEL_CHANGE_ROLE, type ModelChangeEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RowSession,
	reply,
	requestedOf,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-fallback-record" });

const SONNET = getBundledModel("anthropic", "claude-sonnet-4-5");
const MINI = getBundledModel("openai", "gpt-4o-mini");
const MINI_ROUTE = "openai/gpt-4o-mini";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const DEEPSEEK = { provider: "openrouter", id: "deepseek/deepseek-v4-pro" } as const;

const opened: Array<{ authStorage: AuthStorage; dir: TempDir }> = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const { authStorage, dir } of opened.splice(0)) {
		authStorage.close();
		dir.removeSync();
	}
});

/** A registry over its own empty models.yml and in-memory keys. */
function registry(): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	const dir = TempDir.createSync("@pi-model-route-fallback-record-");
	opened.push({ authStorage, dir });
	return new ModelRegistry(authStorage, dir.join("models.yml"));
}

/** The turn recovery of a session requesting `requested`, whose transcript is `sessionManager`. */
function recoveryOver(sessionManager: SessionManager, requested = SONNET): TurnRecovery {
	const settings = Settings.isolated();
	const modelRegistry = registry();
	const host = {
		sessionManager,
		settings,
		modelRegistry,
		configWarnings: [],
		model: () => requested,
		requestedModel: () => requested,
		modelRouter: () => new ModelRouter({ registry: modelRegistry, settings }),
		thinkingLevel: () => undefined,
		emitSessionEvent: async () => {},
	} as unknown as TurnRecoveryHost;
	return new TurnRecovery(host, { deferFallbackChainValidation: true });
}

const modelChanges = (sessionManager: SessionManager): ModelChangeEntry[] =>
	sessionManager.getEntries().flatMap(entry => (entry.type === "model_change" ? [entry] : []));

/** The models of the moves the transcript recorded (flagged entries), in order. */
const moves = (sessionManager: SessionManager): string[] =>
	modelChanges(sessionManager).flatMap(entry => (entry.resolvedModelIsFallback === true ? [entry.model] : []));

/** The reason the router gives for passing `route` over at the effort cap `cap`. */
const capReason = (route: string, cap: Effort): string => `effort cap ${cap}: ${route} has no effort at or under it`;

/** A file-backed session manager in a directory removed after the test. */
function fileSession(): SessionManager {
	const dir = TempDir.createSync("@pi-model-route-fallback-file-");
	rows.onCleanup(() => dir.removeSync());
	return SessionManager.create(dir.path(), dir.path());
}

/** Closes `first`'s session, as an exit does, and resumes its transcript as `omp --resume` does. */
async function resumeOf(first: RowSession, settings: Record<string, unknown>): Promise<RowSession> {
	await first.sessionManager.flush();
	const file = first.sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	await first.live.dispose();
	return rows.start({ sessionManager: await SessionManager.open(file) }, settings);
}

/** The Agent Hub's history of `sessionManager`'s transcript, read as a parked subagent's (`persisted-scan.ts`). */
async function scanned(sessionManager: SessionManager, id: string) {
	await sessionManager.flush();
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const dir = TempDir.createSync("@pi-model-route-fallback-scan-");
	rows.onCleanup(() => dir.removeSync());
	await Bun.write(path.join(dir.path(), "main.jsonl"), "");
	await Bun.write(path.join(dir.path(), "main", `${id}.jsonl`), await Bun.file(file).text());
	const registry = new AgentRegistry();
	await registerPersistedSubagents(registry, path.join(dir.path(), "main.jsonl"));
	return registry.get(id)?.history;
}

describe("the transcript's record of the router's moves", () => {
	it("a move past a requested model whose usage is spent records the move as usage-preflight, field for field", async () => {
		const sessionManager = SessionManager.inMemory();
		const recovery = recoveryOver(sessionManager);
		const reason = `usage spent for ${formatModelStringWithRouting(SONNET)}`;

		await recovery.onRouteInstalled(SONNET, MINI, SONNET, () => true, reason);

		const changes = modelChanges(sessionManager);
		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatchObject({
			model: formatModelStringWithRouting(MINI),
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: true,
			fallback: { from: formatRetryFallbackSelector(SONNET, undefined), trigger: "usage-preflight", reason },
		});
	});

	it("a move past a requested model with no effort at or under the cap records the move as effort-cap", async () => {
		const sessionManager = SessionManager.inMemory();
		const deepseek = rows.model(DEEPSEEK.provider, DEEPSEEK.id);
		const recovery = recoveryOver(sessionManager, deepseek);
		const reason = capReason(routeOf(deepseek), Effort.Low);

		await recovery.onRouteInstalled(deepseek, MINI, deepseek, () => true, reason);

		const changes = modelChanges(sessionManager);
		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatchObject({
			model: formatModelStringWithRouting(MINI),
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: true,
			fallback: { from: formatRetryFallbackSelector(deepseek, undefined), trigger: "effort-cap", reason },
		});
	});

	it("a run back on the requested model after a recorded move records the return: an unflagged entry under the fallback role, marked fallbackReturn", async () => {
		const sessionManager = SessionManager.inMemory();
		const recovery = recoveryOver(sessionManager);

		await recovery.onRouteInstalled(
			SONNET,
			MINI,
			SONNET,
			() => true,
			`${formatModelStringWithRouting(SONNET)} cools`,
		);
		await recovery.onRouteInstalled(MINI, SONNET, SONNET, () => true);

		const changes = modelChanges(sessionManager);
		expect(changes).toHaveLength(2);
		expect(changes[0]).toMatchObject({ model: formatModelStringWithRouting(MINI), resolvedModelIsFallback: true });
		expect(changes[1]).toMatchObject({
			model: formatModelStringWithRouting(SONNET),
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: false,
			fallbackReturn: true,
		});
		expect(changes[1]?.fallback).toBeUndefined();
	});

	it("a route back on the requested model that no hook installed records the return the same way", async () => {
		const sessionManager = SessionManager.inMemory();
		const recovery = recoveryOver(sessionManager);

		await recovery.onRouteInstalled(
			SONNET,
			MINI,
			SONNET,
			() => true,
			`${formatModelStringWithRouting(SONNET)} cools`,
		);
		await recovery.onRouteKept(SONNET, SONNET);

		const changes = modelChanges(sessionManager);
		expect(changes).toHaveLength(2);
		expect(changes[1]).toMatchObject({
			model: formatModelStringWithRouting(SONNET),
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: false,
			fallbackReturn: true,
		});
		expect(changes[1]?.fallback).toBeUndefined();
	});

	it("a none answer that leaves only a keyless route names why the requested model passed over", async () => {
		const modelRegistry = registry();
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue(undefined);
		const router = new ModelRouter({ registry: modelRegistry, settings: Settings.isolated() });
		const requested: RouteCandidate = { model: SONNET, requested: true };
		const fallback: RouteCandidate = { model: MINI };

		const answer = await router.choose({
			candidates: [requested, fallback],
			admits: candidate => candidate !== requested,
		});

		expect(answer).toEqual({
			kind: "none",
			keyless: [fallback],
			passedOver: `usage spent for ${formatModelStringWithRouting(SONNET)}`,
		});
	});

	it("the router names the cap and the model it passes over for having no effort at or under the cap", async () => {
		const modelRegistry = registry();
		const key = "test-key";
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue(key);
		const router = new ModelRouter({ registry: modelRegistry, settings: Settings.isolated() });
		const deepseek = rows.model(DEEPSEEK.provider, DEEPSEEK.id);
		expect(modelSupportsEffortCeiling(deepseek, Effort.Low)).toBe(false);
		const requested: RouteCandidate = { model: deepseek, requested: true };
		const fallback: RouteCandidate = { model: MINI };

		const answer = await router.choose({ candidates: [requested, fallback], ceiling: Effort.Low });

		expect(answer).toEqual({
			kind: "model",
			candidate: fallback,
			apiKey: key,
			passedOver: capReason(routeOf(deepseek), Effort.Low),
		});
	});
});

describe("the effort cap", () => {
	it("a model with an effort at or under the cap serves at the cap, with no move and no entry", async () => {
		expect(modelSupportsEffortCeiling(rows.sol, Effort.Low)).toBe(true);
		const { live, requests, sessionManager } = rows.session({
			model: rows.sol,
			chains: { [SOL_ROUTE]: [MINI_ROUTE] },
			extra: { thinkingLevel: Effort.High, thinkingLevelCeiling: Effort.Low },
			answer: () => OK,
		});

		await turn(live, "Work on Sol under a low effort cap");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(requests[0]?.options?.reasoning).toBe(Effort.Low);
		expect(modelChanges(sessionManager)).toEqual([]);
	});

	it("a move past the cap writes one flagged effort-cap entry and its return the return entry; the stored-transcript scan reports the fallback, flagged, while it serves, and the requested model after the return", async () => {
		const deepseek = rows.model(DEEPSEEK.provider, DEEPSEEK.id);
		expect(modelSupportsEffortCeiling(deepseek, Effort.Low)).toBe(false);
		let capped = true;
		const { live, requests, sessionManager } = rows.session({
			model: deepseek,
			chains: { [routeOf(deepseek)]: [SOL_ROUTE] },
			sessionManager: fileSession(),
			extra: { thinkingLevel: Effort.Low, thinkingLevelCeiling: () => (capped ? Effort.Low : undefined) },
			answer: () => OK,
		});

		await turn(live, "DeepSeek is above the cap");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		const [move] = modelChanges(sessionManager);
		expect(modelChanges(sessionManager)).toHaveLength(1);
		expect(move).toMatchObject({
			model: SOL_ROUTE,
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: true,
			fallback: { trigger: "effort-cap", reason: capReason(routeOf(deepseek), Effort.Low) },
		});
		expect(move?.fallback?.from.startsWith(routeOf(deepseek))).toBe(true);
		expect(await scanned(sessionManager, "CapWhileServing")).toMatchObject({
			resolvedModel: SOL_ROUTE,
			resolvedModelIsFallback: true,
		});

		capped = false;
		await turn(live, "The cap is lifted");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, routeOf(deepseek)]);
		const changes = modelChanges(sessionManager);
		expect(changes).toHaveLength(2);
		expect(changes[1]).toMatchObject({
			model: routeOf(deepseek),
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: false,
			fallbackReturn: true,
		});
		expect(changes[1]?.fallback).toBeUndefined();
		expect(await scanned(sessionManager, "CapAfterReturn")).toMatchObject({
			resolvedModel: routeOf(deepseek),
			resolvedModelIsFallback: false,
		});
	});
});

describe("a session that moved to a fallback and stopped", () => {
	it("resumes (`omp --resume`) on its requested model at its thinking level", async () => {
		const settings = {
			modelRoles: { default: OPUS_ROUTE },
			"retry.maxRetries": 0,
			"retry.fallbackChains": { default: [SOL_ROUTE] },
		};
		const first = await rows.start({ sessionManager: fileSession(), thinkingLevel: Effort.High }, settings, model =>
			routeOf(model) === OPUS_ROUTE ? OVERLOADED : OK,
		);
		expect(first.live.configuredThinkingLevel()).toBe(Effort.High);

		await turn(first.live, "Fail on Opus, then stop on Sol");

		// The session moved to Sol, and the transcript recorded the move.
		expect(routesOf(first.requests)).toEqual([OPUS_ROUTE, SOL_ROUTE]);
		expect(first.live.model && routeOf(first.live.model)).toBe(SOL_ROUTE);
		expect(moves(first.sessionManager)).toEqual([SOL_ROUTE]);

		const resumed = await resumeOf(first, settings);

		const requested = requestedOf(resumed.live);
		expect(requested && routeOf(requested)).toBe(OPUS_ROUTE);
		expect(resumed.live.configuredThinkingLevel()).toBe(Effort.High);
	});

	it.each([
		{ label: "and stopped there", returned: false },
		{ label: "then returned to the pick", returned: true },
	])(
		"a temporary pick that moved to its fallback $label resumes on the pick at the pick's level",
		async ({ returned }) => {
			const settings = {
				modelRoles: { default: OPUS_ROUTE },
				"retry.maxRetries": 0,
				"retry.fallbackChains": { [SOL_ROUTE]: [MINI_ROUTE] },
			};
			let failing = true;
			const first = await rows.start(
				{ sessionManager: fileSession(), thinkingLevel: Effort.High },
				settings,
				model => (failing && routeOf(model) === SOL_ROUTE ? OVERLOADED : OK),
			);
			await first.live.setModelTemporary(rows.sol, Effort.Medium);
			expect(first.sessionManager.getSessionLocalModelChange()).toMatchObject({
				model: SOL_ROUTE,
				role: "temporary",
			});

			await turn(first.live, "Fail on the pick");

			expect(routesOf(first.requests)).toEqual([SOL_ROUTE, MINI_ROUTE]);
			expect(moves(first.sessionManager)).toEqual([MINI_ROUTE]);
			if (returned) {
				failing = false;
				rows.registry.clearSuppressedSelectors();
				await turn(first.live, "Back on the pick");
				expect(routesOf(first.requests).at(-1)).toBe(SOL_ROUTE);
				expect(modelChanges(first.sessionManager).at(-1)).toMatchObject({
					model: SOL_ROUTE,
					role: EPHEMERAL_MODEL_CHANGE_ROLE,
					resolvedModelIsFallback: false,
					fallbackReturn: true,
				});
			}

			const resumed = await resumeOf(first, settings);

			const requested = requestedOf(resumed.live);
			expect(requested && routeOf(requested)).toBe(SOL_ROUTE);
			expect(resumed.live.configuredThinkingLevel()).toBe(Effort.Medium);
		},
	);

	it("a temporary pick that moved along its chain twice and returned resumes on the pick at the pick's level", async () => {
		const settings = {
			modelRoles: { default: OPUS_ROUTE },
			"retry.maxRetries": 0,
			"retry.fallbackChains": { [SOL_ROUTE]: [MINI_ROUTE, GEMINI_ROUTE] },
		};
		let failing = true;
		const first = await rows.start({ sessionManager: fileSession(), thinkingLevel: Effort.High }, settings, model =>
			failing && (routeOf(model) === SOL_ROUTE || routeOf(model) === MINI_ROUTE) ? OVERLOADED : OK,
		);
		await first.live.setModelTemporary(rows.sol, Effort.Medium);

		await turn(first.live, "Fail on the pick and on its first fallback");

		expect(routesOf(first.requests)).toEqual([SOL_ROUTE, MINI_ROUTE, GEMINI_ROUTE]);
		expect(moves(first.sessionManager)).toEqual([MINI_ROUTE, GEMINI_ROUTE]);
		failing = false;
		rows.registry.clearSuppressedSelectors();
		await turn(first.live, "Back on the pick");
		expect(routesOf(first.requests).at(-1)).toBe(SOL_ROUTE);
		expect(modelChanges(first.sessionManager).at(-1)).toMatchObject({
			model: SOL_ROUTE,
			resolvedModelIsFallback: false,
			fallbackReturn: true,
		});

		const resumed = await resumeOf(first, settings);

		const requested = requestedOf(resumed.live);
		expect(requested && routeOf(requested)).toBe(SOL_ROUTE);
		expect(resumed.live.configuredThinkingLevel()).toBe(Effort.Medium);
	});

	it.each([
		{ label: "after a pick", moved: false },
		{ label: "from the fallback back to the cooling pick, written like a return", moved: true },
	])("a context promotion $label still resumes on the default, as before", async ({ moved }) => {
		// Written as each writer writes it: startup's default, a temporary pick, the router's move, and a context
		// promotion (`setModelTemporary(..., { ephemeral: true })`: the fallback role, unflagged, unmarked).
		const sessionManager = fileSession();
		sessionManager.appendModelChange(OPUS_ROUTE);
		sessionManager.appendThinkingLevelChange(Effort.High, Effort.High);
		sessionManager.appendModelChange(SOL_ROUTE, "temporary");
		sessionManager.appendThinkingLevelChange(Effort.Medium, Effort.Medium);
		if (moved) {
			sessionManager.appendModelChange(MINI_ROUTE, EPHEMERAL_MODEL_CHANGE_ROLE, {
				fallback: { from: `${SOL_ROUTE}:medium`, trigger: "request-error", reason: "503 Service Unavailable" },
			});
		}
		const promoted = moved ? SOL_ROUTE : MINI_ROUTE;
		sessionManager.appendModelChange(promoted, EPHEMERAL_MODEL_CHANGE_ROLE);
		expect(modelChanges(sessionManager).at(-1)).toMatchObject({
			model: promoted,
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: false,
		});
		expect(modelChanges(sessionManager).at(-1)?.fallbackReturn).toBeUndefined();
		sessionManager.appendMessage({ role: "user", content: "Work on the promoted model", timestamp: Date.now() });
		sessionManager.appendMessage(reply(rows.sol, "Worked", 10));
		await sessionManager.flush();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file");

		const resumed = await rows.start(
			{ sessionManager: await SessionManager.open(file) },
			{ modelRoles: { default: OPUS_ROUTE } },
		);

		const requested = requestedOf(resumed.live);
		expect(requested && routeOf(requested)).toBe(OPUS_ROUTE);
	});

	it("a level a person sets right after a move, with no entry between, survives the resume", async () => {
		const settings = {
			modelRoles: { default: OPUS_ROUTE },
			"retry.maxRetries": 0,
			"retry.fallbackChains": { default: [SOL_ROUTE] },
		};
		const started: { session?: RowSession } = {};
		let picked = false;
		const first = await rows.start({ sessionManager: fileSession(), thinkingLevel: Effort.High }, settings, model => {
			if (routeOf(model) === OPUS_ROUTE) return OVERLOADED;
			// The person's change lands while Sol's first request runs: after the move's record, before any reply.
			if (!picked) {
				picked = true;
				started.session?.live.setThinkingLevel(Effort.Low);
			}
			return OK;
		});
		started.session = first;

		await turn(first.live, "Fail on Opus, then change the level on Sol");

		expect(moves(first.sessionManager)).toEqual([SOL_ROUTE]);
		expect(first.live.configuredThinkingLevel()).toBe(Effort.Low);

		const resumed = await resumeOf(first, settings);

		expect(resumed.live.configuredThinkingLevel()).toBe(Effort.Low);
		const requested = requestedOf(resumed.live);
		expect(requested && routeOf(requested)).toBe(OPUS_ROUTE);
	});
});
