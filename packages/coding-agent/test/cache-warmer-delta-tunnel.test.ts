import { afterEach, expect, mock, test, vi } from "bun:test";
import type { Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";

// Each send names the route it took: the delta tunnel (mocked) or the caller's plain HTTP fetch.
const routes: string[] = [];
mock.module("@oh-my-pi/pi-ai/utils/tunnel-fetch", () => ({
	tunnelFetch: () => async () => {
		routes.push("tunnel");
		return new Response("{}", { status: 400 });
	},
}));

const context: Context = {
	systemPrompt: ["Warm a cached prefix."],
	messages: [{ role: "user", content: "Keep the prefix.", timestamp: 1 }],
};

afterEach(() => {
	vi.useRealTimers();
});

// A refresh goes out through the session's stream, which takes `providers.deltaTunnel` (on by
// default) for a request that leaves `deltaTunnel` unset. The refresh must take the route the
// request it refreshes took, or it writes another provider-side cache entry.
test.each([
	{ setting: false, option: undefined, route: "http" },
	{ setting: true, option: undefined, route: "tunnel" },
	{ setting: true, option: true, route: "tunnel" },
	{ setting: true, option: false, route: "http" },
])(
	"a refresh goes through $route with providers.deltaTunnel=$setting and the request's deltaTunnel=$option",
	async ({ setting, option, route }) => {
		vi.useFakeTimers();
		routes.length = 0;
		const model = buildModel({
			id: "anthropic/claude-sonnet-4-6",
			name: "Claude",
			provider: "stencil",
			api: "anthropic-messages",
			baseUrl: "https://cloud.stencil.so",
			input: ["text"],
			reasoning: false,
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200_000,
			maxTokens: 8192,
		});
		model.promptCache = { ...model.promptCache, short: 10.001 };
		const stream = createSettingsAwareStreamFn(Settings.isolated({ "providers.deltaTunnel": setting }));
		const warmer = new CacheWarmer({ stream, getMode: () => "streaming", getPromptTokens: () => 100_000 });
		const finished = Promise.withResolvers<void>();
		warmer.onRefreshEnd = () => finished.resolve();
		const options: SimpleStreamOptions = {
			apiKey: "fixture",
			sessionId: "delta-tunnel-route",
			deltaTunnel: option,
			fetch: async () => {
				routes.push("http");
				return new Response("{}", { status: 400 });
			},
		};
		try {
			warmer.start({ model, context, options }, () => undefined);
			expect(warmer.status).toMatchObject({ state: "scheduled", decision: { action: "warm" } });
			vi.advanceTimersByTime(1);
			await finished.promise;
			expect(routes).toEqual([route]);
		} finally {
			warmer.cancel();
		}
	},
	10_000,
);
