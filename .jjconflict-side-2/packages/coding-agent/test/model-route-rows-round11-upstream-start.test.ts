/**
 * The row of LINUX-2309's `c-member-tests` for the `@upstream` start (dispatch comment 25a83c57): a session whose
 * `enabledModels` scope holds an OpenRouter model, and whose remembered `default` role names that model pinned to one
 * upstream (`provider/id@upstream`), starts on the pinned route and keeps it. The row runs the CLI's startup as
 * `main.ts` does (`resolveScopedModels`, `buildSessionOptions`, then `createAgentSession` with the options they give)
 * and asserts the route and the upstream allowlist of the session's requests, before and after discovery refreshes
 * the model's catalog row. At 54e755b0 `buildSessionOptions` took the scoped model of the role's provider/id, so the
 * session started and served on the unpinned model.
 */
import { describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions, resolveScopedModels } from "@oh-my-pi/pi-coding-agent/main";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { OPUS_ROUTE, routeOf, routesOf, turn, useRouteRows } from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round11-upstream-start" });

const GLM_ROUTE = "openrouter/z-ai/glm-4.7";
const GLM_CEREBRAS_ROUTE = `${GLM_ROUTE}@cerebras`;

/** The upstream allowlist an OpenRouter request of `model` carries (`openRouterRouting.only`), if any. */
function allowlistOf(model: Model | undefined): readonly string[] | undefined {
	const compat: unknown = model?.compat;
	if (!compat || typeof compat !== "object" || !("openRouterRouting" in compat)) return undefined;
	const routing: unknown = compat.openRouterRouting;
	return routing && typeof routing === "object" && "only" in routing && Array.isArray(routing.only)
		? routing.only
		: undefined;
}

/** The models `live`'s agent handed to its stream, in order: each is what the provider request is built from. */
function sentModels(live: AgentSession): Model[] {
	const sent: Model[] = [];
	const stream = live.agent.streamFn;
	live.agent.streamFn = (...args) => {
		sent.push(args[0]);
		return stream(...args);
	};
	return sent;
}

/** Resolves after a macrotask turn: every microtask chain queued before it (a session's waiters) has run. */
function drainMicrotasks(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/**
 * Model discovery held until the returned function lands it: from then on the catalog's row of `refreshed`'s
 * provider/id is `refreshed` (discovery's row, which carries no `@upstream` pin), and the startup waiters
 * (`awaitInitialBackgroundRefresh`) resume.
 */
function holdDiscovery(refreshed: Model): () => Promise<void> {
	const settled = Promise.withResolvers<void>();
	rows.onCleanup(() => settled.resolve());
	let landed = false;
	const find = rows.registry.find.bind(rows.registry);
	vi.spyOn(rows.registry, "awaitInitialBackgroundRefresh").mockImplementation(() => settled.promise);
	vi.spyOn(rows.registry, "find").mockImplementation((provider, id) =>
		landed && provider === refreshed.provider && id === refreshed.id ? refreshed : find(provider, id),
	);
	return async () => {
		landed = true;
		settled.resolve();
		// The session's discovery waiters resume on the resolution and run as microtasks.
		await drainMicrotasks();
	};
}

describe("c-member-tests rows: review round 11 of the member (comment 25a83c57), the @upstream start", () => {
	it("round 11, the @upstream start (start a scoped session on its default role's @upstream route): with enabledModels [GLM, Opus] and a remembered default role GLM@cerebras, the CLI's startup starts the session on GLM@cerebras, sends its first request there with the cerebras allowlist, and keeps the next request there after discovery refreshes GLM's catalog row", async () => {
		const glm = rows.model("openrouter", "z-ai/glm-4.7");
		// Discovery reports another context window for GLM's catalog row (`main.ts` starts it after the session).
		const land = holdDiscovery({ ...glm, contextWindow: Math.floor((glm.contextWindow ?? 200_000) / 2) });
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			enabledModels: [GLM_ROUTE, OPUS_ROUTE],
			modelRoles: { default: GLM_CEREBRAS_ROUTE },
		});
		const parsed = parseArgs([]);
		const scopedModels = await resolveScopedModels(parsed, rows.registry, settings);
		const options = await buildSessionOptions(
			parsed,
			scopedModels,
			SessionManager.inMemory(),
			rows.registry,
			settings,
		);
		const { live, requests } = await rows.start({ ...options, cwd: rows.dir, settings });
		const started = live.model && routeOf(live.model);
		const sent = sentModels(live);

		await turn(live, "The first request");
		await land();
		await turn(live, "After discovery");

		expect({
			started,
			routes: routesOf(requests),
			allowlists: sent.map(allowlistOf),
		}).toEqual({
			started: GLM_CEREBRAS_ROUTE,
			routes: [GLM_CEREBRAS_ROUTE, GLM_CEREBRAS_ROUTE],
			allowlists: [["cerebras"], ["cerebras"]],
		});
	});
});
