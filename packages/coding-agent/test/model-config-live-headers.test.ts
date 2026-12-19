import { afterEach, describe, expect, it } from "bun:test";
import { requestOpenAiRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction/openai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	createConfigHeaderResolver,
	invalidateAllCommandConfigs,
} from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";

const TEMP_ENV_KEYS: string[] = [];

function setEnv(key: string, value: string): void {
	TEMP_ENV_KEYS.push(key);
	process.env[key] = value;
}

function delayedValueCommand(value: string): string {
	if (process.platform !== "win32") return `!sleep 0.15; printf %s ${JSON.stringify(value)}`;
	return `!${JSON.stringify(process.execPath)} -e ${JSON.stringify(
		`setTimeout(() => process.stdout.write(${JSON.stringify(value)}), 150)`,
	)}`;
}

afterEach(() => {
	for (const key of TEMP_ENV_KEYS.splice(0)) delete process.env[key];
	invalidateAllCommandConfigs();
});

describe("async config header materialization", () => {
	it("sends command-backed headers on native Responses compaction", async () => {
		const model = {
			...buildModel({
				id: "gpt-5",
				name: "Test",
				api: "openai-responses",
				provider: "custom",
				baseUrl: "https://example.test/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200000,
				maxTokens: 4096,
			}),
			resolveHeaders: createConfigHeaderResolver([{ "X-Request-Tag": delayedValueCommand("work:compaction") }]),
		};
		let capturedHeaders: Headers | undefined;
		await requestOpenAiRemoteCompaction(model, "test-key", [], "Summarize.", undefined, {
			fetch: async (input, init) => {
				expect(String(input)).toBe("https://example.test/v1/responses/compact");
				capturedHeaders = new Headers(init?.headers);
				return Response.json({ output: [{ type: "compaction", encrypted_content: "summary" }] });
			},
		});

		expect(capturedHeaders?.get("X-Request-Tag")).toBe("work:compaction");
	});

	it("cancels while a header source remains pending instead of returning missing headers", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<Record<string, string>>();
		const resolver = createConfigHeaderResolver([
			async () => {
				started.resolve();
				return release.promise;
			},
		]);
		if (!resolver) throw new Error("Expected a header resolver");
		const controller = new AbortController();
		const pending = resolver(controller.signal);
		try {
			await started.promise;
			controller.abort();
			await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		} finally {
			release.resolve({ Authorization: "too late" });
		}
	});

	it("merges nested resolvers with later sources taking precedence", async () => {
		const inner = createConfigHeaderResolver([{ "X-Tenant": "old", "X-Keep": "k" }]);
		const outer = createConfigHeaderResolver([inner, { "X-Tenant": "new" }]);

		expect(await outer?.()).toEqual({ "X-Tenant": "new", "X-Keep": "k" });
	});

	it("applies authHeader after explicit sources", async () => {
		setEnv("OMP_TEST_LIVE_KEY", "sekret");
		const resolver = createConfigHeaderResolver([{ Authorization: "wrong", "X-Keep": "k" }], {
			authHeader: true,
			apiKeyConfig: "OMP_TEST_LIVE_KEY",
		});

		expect(await resolver?.()).toEqual({ Authorization: "Bearer sekret", "X-Keep": "k" });
	});

	it("reads environment-backed values for every request", async () => {
		setEnv("OMP_TEST_LIVE_DYN", "v1");
		const resolver = createConfigHeaderResolver([{ "X-Dyn": "OMP_TEST_LIVE_DYN" }]);

		expect((await resolver?.())?.["X-Dyn"]).toBe("v1");
		setEnv("OMP_TEST_LIVE_DYN", "v2");
		expect((await resolver?.())?.["X-Dyn"]).toBe("v2");
	});

	it("does not block timers while a command-backed header resolves", async () => {
		const resolver = createConfigHeaderResolver([{ Authorization: delayedValueCommand("token") }]);
		let timerFired = false;
		const timer = setTimeout(() => {
			timerFired = true;
		}, 20);

		const pending = resolver?.();
		// Real time is intentional: fake timers cannot detect event-loop blocking
		// by a synchronous child-process API, which is the regression under test.
		await Bun.sleep(50);
		expect(timerFired).toBe(true);
		expect(await pending).toEqual({ Authorization: "token" });
		clearTimeout(timer);
	});

	it("resolves a deeply composed parent-child chain once per layer", async () => {
		const depth = 64;
		let baseReads = 0;
		const base = async (): Promise<Record<string, string>> => {
			baseReads++;
			return { "X-Base": "b" };
		};
		let resolver = createConfigHeaderResolver([base]);
		for (let i = 0; i < depth; i++) {
			resolver = createConfigHeaderResolver([resolver, { [`X-L${i}`]: String(i) }]);
		}

		const headers = await resolver?.();
		expect(Object.keys(headers ?? {})).toHaveLength(depth + 1);
		expect(headers?.["X-Base"]).toBe("b");
		expect(headers?.[`X-L${depth - 1}`]).toBe(String(depth - 1));
		expect(baseReads).toBe(1);
	});
});
