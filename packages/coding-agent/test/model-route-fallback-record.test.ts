/**
 * The transcript's record of the router's moves: each move onto a fallback writes a `model_change` flagged
 * `resolvedModelIsFallback` under the fallback role with its cause (`fallback: { from, trigger, reason }`), each other
 * model the effort cap passed over on the way writes one flagged `effort-cap` entry naming the same route, and a
 * run back on the requested model writes an unflagged entry under the same role, marked `fallbackReturn`. A restore
 * passes over these fallback-role records and nothing else, so a session that moved to a fallback and stopped resumes
 * on its requested model (a configured one or a session-local pick) at the newest thinking level no fallback set,
 * while a context promotion, which writes the fallback role unflagged and unmarked, still restores the default as
 * before, and a flagged entry of another role is read as before.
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
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	type ModelChangeEntry,
	SELECTOR_FALLBACK_SERVED_ENTRY_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { mintSessionId, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	HOUR_MS,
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

const S46_ROUTE = "anthropic/claude-sonnet-4-6";

/** Claude Sonnet 4.6 with no effort under xhigh, so an effort cap of low passes it over as it does DeepSeek V4 Pro. */
const XHIGH_FLOOR_YML = `  anthropic:
    modelOverrides:
      claude-sonnet-4-6:
        thinking: {mode: anthropic-adaptive, efforts: [xhigh, max]}
`;

const rows = useRouteRows({ name: "model-route-fallback-record", extraYml: XHIGH_FLOOR_YML });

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
	const bytes = await Bun.file(file).bytes();
	const prefix = sessionHeaderFromPrefix(bytes);
	if (!prefix) throw new Error("Expected a session header");
	// A parked snapshot needs its own identity, not another path to the live writer.
	const snapshot = new Blob([
		bytes.subarray(0, prefix.start),
		JSON.stringify({ ...prefix.header, id: mintSessionId() }),
		bytes.subarray(prefix.end),
	]);
	const dir = TempDir.createSync("@pi-model-route-fallback-scan-");
	rows.onCleanup(() => dir.removeSync());
	await Bun.write(path.join(dir.path(), "main.jsonl"), "");
	await Bun.write(path.join(dir.path(), "main", `${id}.jsonl`), snapshot);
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

		const reason = capReason(routeOf(deepseek), Effort.Low);
		expect(answer).toEqual({
			kind: "model",
			candidate: fallback,
			apiKey: key,
			passedOver: reason,
			capped: [{ route: routeOf(deepseek), reason }],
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

	it("two models the cap passes over before a fallback serves write two effort-cap entries naming the fallback, then one return", async () => {
		const deepseek = rows.model(DEEPSEEK.provider, DEEPSEEK.id);
		const sonnet46 = rows.model("anthropic", "claude-sonnet-4-6");
		expect(routeOf(sonnet46)).toBe(S46_ROUTE);
		expect(modelSupportsEffortCeiling(deepseek, Effort.Low)).toBe(false);
		expect(modelSupportsEffortCeiling(sonnet46, Effort.Low)).toBe(false);
		let capped = true;
		const { live, requests, sessionManager } = rows.session({
			model: deepseek,
			chains: { [routeOf(deepseek)]: [S46_ROUTE, SOL_ROUTE] },
			sessionManager: fileSession(),
			extra: { thinkingLevel: Effort.Low, thinkingLevelCeiling: () => (capped ? Effort.Low : undefined) },
			answer: () => OK,
		});

		await turn(live, "DeepSeek and Sonnet 4.6 are above the cap");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		const moved = modelChanges(sessionManager);
		expect(moved).toHaveLength(2);
		// The move: from the requested model, whose pass-over for the cap is its cause.
		expect(moved[0]).toMatchObject({
			model: SOL_ROUTE,
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: true,
			fallback: { trigger: "effort-cap", reason: capReason(routeOf(deepseek), Effort.Low) },
		});
		expect(moved[0]?.fallback?.from.startsWith(routeOf(deepseek))).toBe(true);
		// The other model the cap passed over: its own entry, naming the route that serves.
		expect(moved[1]).toMatchObject({
			model: SOL_ROUTE,
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: true,
			fallback: { from: S46_ROUTE, trigger: "effort-cap", reason: capReason(S46_ROUTE, Effort.Low) },
		});
		expect(await scanned(sessionManager, "TwoCappedWhileServing")).toMatchObject({
			resolvedModel: SOL_ROUTE,
			resolvedModelIsFallback: true,
		});

		capped = false;
		await turn(live, "The cap is lifted");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, routeOf(deepseek)]);
		const changes = modelChanges(sessionManager);
		expect(changes).toHaveLength(3);
		expect(changes[2]).toMatchObject({
			model: routeOf(deepseek),
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: false,
			fallbackReturn: true,
		});
		expect(changes[2]?.fallback).toBeUndefined();
		expect(await scanned(sessionManager, "TwoCappedAfterReturn")).toMatchObject({
			resolvedModel: routeOf(deepseek),
			resolvedModelIsFallback: false,
		});
	});

	it("a requested model passed over for a cooldown and a later model passed over for the cap write the move with the cooldown's cause and one effort-cap entry", async () => {
		const sonnet46 = rows.model("anthropic", "claude-sonnet-4-6");
		expect(routeOf(sonnet46)).toBe(S46_ROUTE);
		expect(modelSupportsEffortCeiling(sonnet46, Effort.Low)).toBe(false);
		rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + HOUR_MS, "overloaded");
		const { live, requests, sessionManager } = rows.session({
			model: rows.opus,
			chains: { [OPUS_ROUTE]: [S46_ROUTE, SOL_ROUTE] },
			extra: {
				thinkingLevel: Effort.Low,
				// The cap holds Sonnet 4.6 alone.
				thinkingLevelCeiling: model =>
					model !== undefined && routeOf(model) === S46_ROUTE ? Effort.Low : undefined,
			},
			answer: () => OK,
		});

		await turn(live, "Opus cools, and Sonnet 4.6 is above the cap");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		const changes = modelChanges(sessionManager);
		expect(changes).toHaveLength(2);
		expect(changes[0]).toMatchObject({
			model: SOL_ROUTE,
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: true,
			fallback: { trigger: "request-error", reason: `${OPUS_ROUTE} cools (overloaded)` },
		});
		expect(changes[0]?.fallback?.from.startsWith(OPUS_ROUTE)).toBe(true);
		expect(changes[1]).toMatchObject({
			model: SOL_ROUTE,
			role: EPHEMERAL_MODEL_CHANGE_ROLE,
			resolvedModelIsFallback: true,
			fallback: { from: S46_ROUTE, trigger: "effort-cap", reason: capReason(S46_ROUTE, Effort.Low) },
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

	it("a level a person sets between two moves survives the resume", async () => {
		const settings = {
			modelRoles: { default: OPUS_ROUTE },
			"retry.maxRetries": 0,
			"retry.fallbackChains": { default: [SOL_ROUTE, MINI_ROUTE] },
		};
		const started: { session?: RowSession } = {};
		let picked = false;
		const first = await rows.start({ sessionManager: fileSession(), thinkingLevel: Effort.High }, settings, model => {
			if (routeOf(model) === OPUS_ROUTE) return OVERLOADED;
			if (routeOf(model) === SOL_ROUTE) {
				// The person's change lands while Sol's request runs, after the first move's record; Sol then fails too.
				if (!picked) {
					picked = true;
					started.session?.live.setThinkingLevel(Effort.Low);
				}
				return OVERLOADED;
			}
			return OK;
		});
		started.session = first;

		await turn(first.live, "Fail on Opus, change the level on Sol, fail on Sol, stop on Mini");

		expect(routesOf(first.requests)).toEqual([OPUS_ROUTE, SOL_ROUTE, MINI_ROUTE]);
		expect(moves(first.sessionManager)).toEqual([SOL_ROUTE, MINI_ROUTE]);
		expect(first.live.configuredThinkingLevel()).toBe(Effort.Low);

		const resumed = await resumeOf(first, settings);

		expect(resumed.live.configuredThinkingLevel()).toBe(Effort.Low);
		const requested = requestedOf(resumed.live);
		expect(requested && routeOf(requested)).toBe(OPUS_ROUTE);
	});

	it("a transcript an older build wrote, whose two moves each record the fallback's own level, resumes at the level from before the moves", async () => {
		// Each hop records its fallback, then the level its chain entry named; no person changed the level.
		const sessionManager = fileSession();
		sessionManager.appendModelChange(OPUS_ROUTE);
		sessionManager.appendThinkingLevelChange(Effort.High, Effort.High);
		sessionManager.appendModelChange(SOL_ROUTE, EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: { from: `${OPUS_ROUTE}:high`, trigger: "request-error", reason: "503 Service Unavailable" },
		});
		sessionManager.appendThinkingLevelChange(Effort.Medium, Effort.Medium);
		sessionManager.appendModelChange(MINI_ROUTE, EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: { from: `${SOL_ROUTE}:medium`, trigger: "request-error", reason: "503 Service Unavailable" },
		});
		sessionManager.appendThinkingLevelChange(Effort.Low, Effort.Low);
		sessionManager.appendMessage({ role: "user", content: "Work on the fallback", timestamp: Date.now() });
		sessionManager.appendMessage(reply(MINI, "Worked", 10));
		await sessionManager.flush();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file");

		const resumed = await rows.start(
			{ sessionManager: await SessionManager.open(file) },
			{ modelRoles: { default: OPUS_ROUTE } },
		);

		expect(resumed.live.configuredThinkingLevel()).toBe(Effort.High);
		const requested = requestedOf(resumed.live);
		expect(requested && routeOf(requested)).toBe(OPUS_ROUTE);
	});
});

describe("a flagged entry of another role", () => {
	it("is no router record: neither the role lookup nor the session-local lookup passes over it", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendModelChange(OPUS_ROUTE);
		sessionManager.appendModelChange(SOL_ROUTE, "temporary");
		// An older build's startup replacement, flagged under the role the session was started for.
		sessionManager.appendModelChange(MINI_ROUTE, "smol", {
			fallback: { from: SOL_ROUTE, trigger: "model-unavailable" },
		});
		expect(modelChanges(sessionManager).at(-1)).toMatchObject({
			model: MINI_ROUTE,
			role: "smol",
			resolvedModelIsFallback: true,
		});

		expect(sessionManager.getLastModelChangeRole({ skipRouterMoves: true })).toBe("smol");
		expect(sessionManager.getSessionLocalModelChange()).toBeUndefined();
	});
});

// `setModelTemporary(model, level, { ephemeral: true, fallbackOf })` writes a flagged entry under the fallback role, as a
// router move is written. If it reads as a router move, the session forgets the selector its model serves for: the next
// prompt neither asks for the selector again nor announces the fallback.
describe("a selector's fallback recorded under the fallback role", () => {
	const fallbackOf = { selector: SOL_ROUTE, chainKey: SOL_ROUTE, notice: `Model "${SOL_ROUTE}" not started` };

	it("is the session's last model change, with what follows it, and a router move after it is passed over", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendModelChange(OPUS_ROUTE);
		const selection = sessionManager.appendModelChange(MINI_ROUTE, EPHEMERAL_MODEL_CHANGE_ROLE, { fallbackOf });
		sessionManager.appendCustomEntry(SELECTOR_FALLBACK_SERVED_ENTRY_TYPE, { entryId: selection });
		sessionManager.appendModelChange(OPUS_ROUTE, EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: { from: MINI_ROUTE, trigger: "request-error" },
		});
		expect({
			flagged: modelChanges(sessionManager).find(entry => entry.id === selection)?.resolvedModelIsFallback,
			last: sessionManager.getLastModelChange()?.id,
			fallbackOf: sessionManager.getLastModelChange()?.fallbackOf,
			after: sessionManager.getAfterLastModelChange(),
		}).toEqual({ flagged: true, last: selection, fallbackOf, after: { served: true, noticed: false } });
	});

	it("is passed over without `fallbackOf`, as the router's move it then is", () => {
		// The control: the same flagged entry under the same role, written by the router.
		const sessionManager = SessionManager.inMemory();
		const assigned = sessionManager.appendModelChange(OPUS_ROUTE);
		sessionManager.appendModelChange(MINI_ROUTE, EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: { from: OPUS_ROUTE, trigger: "request-error" },
		});
		expect(sessionManager.getLastModelChange()?.id).toBe(assigned);
	});
});
