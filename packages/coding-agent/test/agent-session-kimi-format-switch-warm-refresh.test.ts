/**
 * `providers.kimiApiFormat` picks the endpoint a Kimi Code request goes to: Kimi's Anthropic-compatible
 * `/v1/messages` or its OpenAI-compatible `/v1/chat/completions`, each with a prompt cache of its own. Once the setting
 * names the other endpoint, no request reads the entry the requests before the change wrote on the first one. The cache
 * warmer replays the newest request to keep the entry the next request reads alive; a replay that keeps refreshing the
 * old endpoint's entry pays for an entry nobody reads, reports it as live, and keeps doing so until the idle limit.
 * Each replay must go out in the format the setting names when it goes out, as it did before requests carried the
 * format they were sent in: the first replay after the change went to the endpoint the next request reads, missed
 * there and stopped the warmer.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgProvidersKimiApiFormat } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

/** Where Kimi Code takes each API format's requests. */
const MESSAGES = "https://api.kimi.com/coding/v1/messages";
const CHAT_COMPLETIONS = "https://api.kimi.com/coding/v1/chat/completions";

/** Prompt tokens each reply reports, enough for the warmer's economics to refresh an idle session's entry. */
const PROMPT_TOKENS = 800_000;

/** When the warmer refreshes an entry that lives 11 seconds: ten seconds before it expires. */
const REFRESH_DELAY_MS = 1_000;

/** How long the test waits for a refresh that must not be sent. */
const WAIT_LIMIT_MS = 8_000;

/**
 * Keeps the warmer's refresh timer off the platform clock until the test fires it. The session arms that timer as it
 * starts warming a request and arms it again when the request is sent; a whole session runs on other platform timers,
 * which fake timers would stop, so only the timers armed inside those two calls are held, and `fire` runs the one
 * left armed.
 */
function holdWarmerTimer(session: AgentSession): { fire(): void } {
	const platformSetTimeout = globalThis.setTimeout;
	const platformClearTimeout = globalThis.clearTimeout;
	const armed = new Map<object, () => void>();
	let arming = false;
	// Typed as the platform's overloads; a held timer only needs the `unref` the warmer calls.
	const setTimeoutHeld = ((handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		if (!arming) return platformSetTimeout(handler, delay, ...args);
		expect(delay).toBe(REFRESH_DELAY_MS);
		const handle = { unref: () => handle };
		armed.set(handle, () => handler(...args));
		return handle;
	}) as typeof setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(setTimeoutHeld);
	vi.spyOn(globalThis, "clearTimeout").mockImplementation(handle => {
		if (typeof handle === "object" && armed.delete(handle)) return;
		platformClearTimeout(handle as number | Timer | undefined);
	});
	const arm = (call: () => void): void => {
		arming = true;
		try {
			call();
		} finally {
			arming = false;
		}
	};
	const startCacheWarming = session.startCacheWarming.bind(session);
	vi.spyOn(session, "startCacheWarming").mockImplementation((model, context, options) =>
		arm(() => startCacheWarming(model, context, options)),
	);
	const markPromptCacheDispatched = session.markPromptCacheDispatched.bind(session);
	vi.spyOn(session, "markPromptCacheDispatched").mockImplementation(context =>
		arm(() => markPromptCacheDispatched(context)),
	);
	return {
		fire() {
			expect(armed.size).toBe(1);
			for (const [handle, run] of armed) {
				armed.delete(handle);
				run();
			}
		},
	};
}

function sse(events: readonly Record<string, unknown>[], named: boolean): Response {
	const body = events
		.map(event =>
			named ? `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n` : `data: ${JSON.stringify(event)}\n\n`,
		)
		.join("");
	return new Response(named ? body : `${body}data: [DONE]\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

/**
 * A streamed `/v1/messages` text reply, `seen <turn>`: the first one wrote the prompt to the cache, a later one (a
 * refresh) read it.
 */
function messagesAnswer(turn: number): Response {
	return sse(
		[
			{
				type: "message_start",
				message: {
					id: `msg_${turn}`,
					type: "message",
					role: "assistant",
					content: [],
					model: "k3",
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 10,
						output_tokens: 0,
						cache_read_input_tokens: turn === 1 ? 0 : PROMPT_TOKENS,
						cache_creation_input_tokens: turn === 1 ? PROMPT_TOKENS : 0,
					},
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `seen ${turn}` } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 3 },
			},
			{ type: "message_stop" },
		],
		true,
	);
}

/** A streamed `/v1/chat/completions` text reply, `seen <turn>`, that found nothing in that endpoint's cache. */
function completionsAnswer(turn: number): Response {
	const chunk = { id: `chatcmpl_${turn}`, object: "chat.completion.chunk", created: 1, model: "k3" };
	return sse(
		[
			{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: `seen ${turn}` } }] },
			{
				...chunk,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: PROMPT_TOKENS, completion_tokens: 3, total_tokens: PROMPT_TOKENS + 3 },
			},
		],
		false,
	);
}

describe("the cache warmer of a Kimi Code session whose providers.kimiApiFormat changes after a reply", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		// Newest first: each session is disposed before the directory it writes under is removed.
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	/**
	 * A Kimi Code session whose warmer runs on the test's clock: `Date.now` holds still, and the warmer's refresh timer
	 * waits for the test. `prompt` sends one main request and returns the slot the warmer scheduled, once the request's
	 * touch and the schedule exist. `fireRefreshTimer` then runs the warmer's timer with the clock `late` ms past that
	 * slot. `urls` lists the endpoints the session's requests went to, and `requested(count)` settles when there are
	 * `count` of them.
	 */
	async function startSession() {
		const dir = TempDir.createSync("@pi-kimi-format-switch-warm-refresh-");
		cleanups.push(() => dir.remove());
		const k3 = getBundledModel<"openai-completions">("kimi-code", "k3");
		// K3 in the Anthropic format its catalog row resolves, with 11-second cache lifetimes, as a models.yml
		// `promptCache` override declares them: the warmer refreshes the entry a second after the reply.
		const model: Model<"openai-completions"> = {
			...k3,
			compat: { ...k3.compat, kimiApiFormat: "anthropic" },
			promptCache: { short: 11, long: 11 },
		};
		const urls: string[] = [];
		const requests = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async input => {
				const url = String(input instanceof Request ? input.url : input);
				if (url !== MESSAGES && url !== CHAT_COMPLETIONS) throw new Error(`Unexpected request to ${url}`);
				urls.push(url);
				requests[urls.length - 1]?.resolve();
				return url === MESSAGES ? messagesAnswer(urls.length) : completionsAnswer(urls.length);
			}),
		);
		cleanups.push(() => spy.mockRestore());
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("kimi-code", "not-a-secret");
		cleanups.push(() => authStorage.close());
		const settings = Settings.isolated({ "compaction.enabled": false, "providers.cacheWarming": "idle" });
		// The setting names the format the catalog's row resolves.
		cfgProvidersKimiApiFormat.set(settings, "anthropic");
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			sessionManager: SessionManager.create(dir.path(), path.join(dir.path(), "sessions")),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
			settings,
			model,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		cleanups.push(() => session.dispose());
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const refreshTimer = holdWarmerTimer(session);
		return {
			session,
			settings,
			urls,
			requested: (count: number) => requests[count - 1]!.promise,
			async prompt(text: string): Promise<number> {
				await session.prompt(text);
				const slot = now + REFRESH_DELAY_MS;
				expect(session.cacheWarmingStatus).toMatchObject({ state: "scheduled", nextWarmAt: slot });
				return slot;
			},
			fireRefreshTimer(slot: number, late: number): void {
				now = slot + late;
				refreshTimer.fire();
			},
		};
	}

	it("refreshes the entry on the endpoint the next request reads while the setting stays, from a timer 2 s late", async () => {
		const { session, urls, requested, prompt, fireRefreshTimer } = await startSession();
		fireRefreshTimer(await prompt("first"), 2_000);

		// Eight seconds left of the 11-second entry, over the five-second floor: the decision goes on to refresh.
		expect(session.cacheWarmingStatus).toMatchObject({ state: "scheduled" });
		await requested(2);
		expect(urls.slice(0, 2)).toEqual([MESSAGES, MESSAGES]);
	}, 30_000);

	it("refuses the refresh a timer 6 s late would send, and warms the entry again after the next request", async () => {
		const { session, urls, requested, prompt, fireRefreshTimer } = await startSession();
		fireRefreshTimer(await prompt("first"), 6_000);

		// Four seconds left of the 11-second entry, under the five-second floor: refused at the timer, nothing sent.
		expect(session.cacheWarmingStatus).toMatchObject({
			state: "inactive",
			reason: "cache expiry safety margin reached",
		});
		expect(urls).toEqual([MESSAGES]);

		fireRefreshTimer(await prompt("second"), 0);
		await requested(3);
		expect(urls.slice(0, 3)).toEqual([MESSAGES, MESSAGES, MESSAGES]);
	}, 30_000);

	it("sends no refresh to the endpoint the setting moved away from", async () => {
		const { settings, urls, requested, prompt, fireRefreshTimer } = await startSession();
		const slot = await prompt("first");
		cfgProvidersKimiApiFormat.set(settings, "openai");
		fireRefreshTimer(slot, 0);
		// A refresh the decision let through goes out after it: wait a while for one that must not come.
		await Promise.race([requested(2), Bun.sleep(WAIT_LIMIT_MS)]);

		// Precondition: the prompt went to the endpoint the catalog's format names.
		expect(urls[0]).toBe(MESSAGES);

		expect(urls.slice(1)).not.toContain(MESSAGES);
	}, 30_000);
});
