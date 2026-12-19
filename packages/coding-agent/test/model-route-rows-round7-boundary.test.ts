/**
 * The rows of LINUX-2309's `c-member-tests` for the seventh review of the member (e23d9142, comment f447384e)
 * that hold the run boundary: findings 3, 9, 15 and 17, each named after its finding (`round 7, finding N (...)`).
 * A run keeps the route it was admitted on; a choice made during a run writes only the requested model, which the
 * next run serves. Each row drives an AgentSession (finding 15 also through the ACP agent) and fails at e23d9142
 * for its finding's reason. At ba438879, before the member, a choice made during a run switched the live model at
 * once and a session kept no requested model apart from its route.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageVisionFallback from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";
import {
	clockAt,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	type RowSessionOptions,
	routeOf,
	routesOf,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round7-boundary" });

const GPT4O_ROUTE = "openai/gpt-4o";
/** The two upstreams an SDK caller allows for an OpenRouter model (`openRouterRouting.only`). */
const UPSTREAMS = ["cerebras", "z-ai"];
const PIXEL: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
	mimeType: "image/png",
};

/** `model` restricted to the upstreams `only`, as an SDK caller sets an OpenRouter model's `openRouterRouting`. */
function restrictedTo(model: Model, only: string[]): Model {
	return { ...model, compat: { ...(model.compat ?? {}), openRouterRouting: { only } } } as Model;
}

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
 * provider/id is `refreshed` (discovery's row, which carries no caller's upstream restriction), and the startup
 * waiters (`awaitInitialBackgroundRefresh`) resume.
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

/**
 * Answers that hold the session's first agent request until `release()`: its run streams meanwhile. Bind the
 * session's `requests` before the first prompt.
 */
function holdFirstRequest(): {
	answer: RowSessionOptions["answer"];
	bind(requests: RouteRequest[]): void;
	reached: Promise<void>;
	release(): void;
} {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let requests: RouteRequest[] = [];
	let held = false;
	return {
		answer: () => {
			if (held || requests.at(-1)?.by !== "agent") return OK;
			held = true;
			reached.resolve();
			// The mock awaits a promised reply (`MockHandler`): the request stays in flight until released.
			return released.promise.then(() => OK) as unknown as MockResponse;
		},
		bind: bound => {
			requests = bound;
		},
		reached: reached.promise,
		release: () => released.resolve(),
	};
}

/** A tool named `name` that answers `text`, after `before` resolves. */
function tool(name: string, text: string, before: () => Promise<void>): AgentTool {
	return {
		name,
		label: name,
		description: `The ${name} tool`,
		parameters: type({}),
		execute: async () => {
			await before();
			return { content: [{ type: "text", text }] };
		},
	};
}

/** The model option's value in each ACP `config_option_update` among `updates`. */
function configuredModels(updates: readonly SessionNotification[]): unknown[] {
	const values: unknown[] = [];
	for (const { update } of updates) {
		if (update.sessionUpdate === "config_option_update") values.push(modelOption(update.configOptions));
	}
	return values;
}

/** The model option's current value among ACP config options. */
function modelOption(options: unknown): unknown {
	if (!Array.isArray(options)) return undefined;
	const option: unknown = options.find(entry => entry && typeof entry === "object" && entry.id === "model");
	return option && typeof option === "object" && "currentValue" in option ? option.currentValue : undefined;
}

describe("c-member-tests rows: review round 7 of the member (e23d9142, f447384e), the run boundary", () => {
	it("round 7, finding 3 (preserve upstream restrictions during metadata refresh): a session that requests GLM restricted to two upstreams while Opus serves for it keeps the restriction through discovery's window refresh, and its next request on GLM after the cooldown carries the allowlist", async () => {
		const glm = rows.model("openrouter", "z-ai/glm-4.7");
		const restricted = restrictedTo(glm, UPSTREAMS);
		const glmRoute = routeOf(restricted);
		// Discovery reports another context window for GLM's catalog row.
		const land = holdDiscovery({ ...glm, contextWindow: Math.floor((glm.contextWindow ?? 200_000) / 2) });
		const startedAt = Date.now();
		const { live, requests } = rows.session({
			model: restricted,
			chains: { [glmRoute]: [OPUS_ROUTE] },
			maxRetries: 0,
			extra: { rebindModelAfterDiscovery: true },
			answer: (model, attempt) => (routeOf(model) === glmRoute && attempt === 1 ? OVERLOADED : OK),
		});
		const sent = sentModels(live);

		await turn(live, "GLM fails over: Opus serves");
		const cooldownEnd = rows.coolingUntil(glmRoute) ?? startedAt + 5 * 60_000;
		await land();
		clockAt(cooldownEnd + 1_000);
		await turn(live, "After GLM's cooldown");

		expect({
			routes: routesOf(requests),
			sentToGlm: sent.filter(model => model.provider === "openrouter").map(allowlistOf),
		}).toEqual({
			routes: [glmRoute, OPUS_ROUTE, glmRoute],
			sentToGlm: [UPSTREAMS, UPSTREAMS],
		});
	});

	it("round 7, finding 9 (do not let a refit replace an admitted sdk route): an SDK host that changes its model resolver from upstream X to upstream Y between tool calls of a run admitted on X leaves that run's next request on X", async () => {
		const gemini = rows.model("openrouter", "google/gemini-3.5-flash");
		const pinTo =
			(upstream: string) =>
			(model: Model): Model =>
				model.provider === gemini.provider && model.id === gemini.id ? restrictedTo(model, [upstream]) : model;
		const onX = pinTo("google-vertex")(gemini);
		const routeX = routeOf(onX);
		const toolStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		rows.onCleanup(() => release.resolve());
		const step = tool("step", "stepped", async () => {
			toolStarted.resolve();
			await release.promise;
		});
		const { live, requests } = rows.session({
			model: onX,
			tools: [step],
			answer: (model, attempt) =>
				routeOf(model) === routeX && attempt === 1
					? { content: [{ type: "toolCall", name: "step", arguments: {} }] }
					: OK,
		});
		// The SDK host fits every model its agent adopts with its resolver: it pins upstream X.
		live.agent.setModelResolver(pinTo("google-vertex"));

		const prompted = live.prompt("Take one step on upstream X");
		await withTimeout(toolStarted.promise, 5_000, "The run on upstream X called no tool");
		// Between the run's tool calls the host's resolver pins upstream Y.
		live.agent.setModelResolver(pinTo("google-ai-studio"));
		release.resolve();
		await prompted;
		await live.waitForIdle();

		expect({
			routes: routesOf(requests),
			oneRun: requests.length === 2 && requests[1]?.run === requests[0]?.run,
		}).toEqual({ routes: [routeX, routeX], oneRun: true });
	});

	describe("round 7, finding 15 (notify acp when only the requested model changes)", () => {
		it("an ACP client that selects GPT-4o while GPT-4o-mini streams, at the same effort, gets a config_option_update naming GPT-4o before the run ends", async () => {
			const hold = holdFirstRequest();
			const { live, requests } = rows.session({
				model: rows.model("openai", "gpt-4o-mini"),
				sessionManager: SessionManager.inMemory(rows.dir),
				extra: { thinkingLevel: ThinkingLevel.Off },
				answer: hold.answer,
			});
			hold.bind(requests);
			const updates: SessionNotification[] = [];
			const connection = {
				sessionUpdate: async (notification: SessionNotification) => {
					updates.push(notification);
				},
				extNotification: async () => {},
				signal: new AbortController().signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const acp = new AcpAgent(connection, async () => live);
			// Cleanups run last first: the held request is released before the ACP agent disposes the session.
			rows.onCleanup(() => acp.dispose());
			rows.onCleanup(() => hold.release());
			await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const created = await acp.newSession({ cwd: rows.dir, mcpServers: [] });

			const prompted = acp.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "Answer on GPT-4o-mini" }],
			});
			await withTimeout(hold.reached, 5_000, "The ACP prompt sent no request");
			const before = updates.length;
			const response = await acp.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: "model",
				value: GPT4O_ROUTE,
			});
			// The ACP agent pushes a config update as the session emits its event, within the selection.
			await drainMicrotasks();
			const whileStreaming = { streaming: live.isStreaming, notified: configuredModels(updates.slice(before)) };
			hold.release();
			await prompted;

			expect({ whileStreaming, answered: modelOption(response.configOptions) }).toEqual({
				whileStreaming: { streaming: true, notified: [GPT4O_ROUTE] },
				answered: GPT4O_ROUTE,
			});
		});

		it("a person's choice of GPT-4o while GPT-4o-mini streams, at the same effort, emits model_changed to the session's subscribers (ACP, RPC, the status line) before the run ends", async () => {
			const hold = holdFirstRequest();
			const { live, requests } = rows.session({
				model: rows.model("openai", "gpt-4o-mini"),
				extra: { thinkingLevel: ThinkingLevel.Off },
				answer: hold.answer,
			});
			hold.bind(requests);
			rows.onCleanup(() => hold.release());
			const events: string[] = [];
			live.subscribe(event => {
				if (event.type === "model_changed" || event.type === "thinking_level_changed") events.push(event.type);
			});

			const prompted = live.prompt("Answer on GPT-4o-mini");
			await withTimeout(hold.reached, 5_000, "The prompt sent no request");
			// RPC `set_model` and ACP's model option call this setter.
			await live.setModel(rows.model("openai", "gpt-4o"));
			const whileStreaming = { streaming: live.isStreaming, events: [...events] };
			hold.release();
			await prompted;
			await live.waitForIdle();

			expect({ whileStreaming, requests: routesOf(requests).length > 0 }).toEqual({
				whileStreaming: { streaming: true, events: ["model_changed"] },
				requests: true,
			});
		});
	});

	it("round 7, finding 17 (do not send a new attachment to an unneeded vision provider): after a person chose vision-capable GPT-4o while a text-only model streamed, the next prompt's image goes to GPT-4o and no vision model is asked to describe it", async () => {
		const textOnly: Model = { ...rows.model("openai", "gpt-4o-mini"), input: ["text"] };
		const described: string[] = [];
		vi.spyOn(imageVisionFallback, "describeAttachedImagesForTextModel").mockImplementation(async (_images, deps) => {
			described.push(routeOf(deps.activeModel));
			return [{ type: "text", text: "A grey pixel." }];
		});
		const hold = holdFirstRequest();
		const { live, requests } = rows.session({
			model: textOnly,
			settings: { "images.describeForTextModels": true },
			extra: { thinkingLevel: ThinkingLevel.Off },
			answer: hold.answer,
		});
		hold.bind(requests);
		rows.onCleanup(() => hold.release());

		const prompted = live.prompt("A text question for the text-only model");
		await withTimeout(hold.reached, 5_000, "The prompt sent no request");
		await live.setModel(rows.model("openai", "gpt-4o"));
		hold.release();
		await prompted;
		await live.waitForIdle();
		await live.prompt("What is in this image?", { images: [PIXEL] });
		await live.waitForIdle();

		const imageRequest = requests.at(-1);
		expect({
			describedFor: described,
			imageRoute: imageRequest?.route,
			imageSent:
				imageRequest?.context.messages.some(
					message =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some(block => block.type === "image"),
				) ?? false,
		}).toEqual({ describedFor: [], imageRoute: GPT4O_ROUTE, imageSent: true });
	});
});
