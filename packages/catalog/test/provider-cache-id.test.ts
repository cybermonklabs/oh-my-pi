import { expect, test } from "bun:test";
import {
	isCredentialScopedModelCacheProvider,
	PROVIDER_DESCRIPTORS,
	resolveModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import { openaiCodexModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";

test("lightweight cache resolver matches every descriptor default", () => {
	for (const descriptor of PROVIDER_DESCRIPTORS) {
		const options = descriptor.createModelManagerOptions({});
		expect(resolveModelCacheProviderId(descriptor.providerId)).toBe(options.cacheProviderId ?? descriptor.providerId);
	}
});

test("lightweight cache resolver matches scoped descriptor inputs", () => {
	const cases = [
		{ providerId: "litellm", baseUrl: "http://litellm.example:4100/v1" },
		{ providerId: "ollama", baseUrl: "http://ollama.example:11434/v1/" },
		{ providerId: "muse-code", baseUrl: "https://api.meta.example/subscriber/v1" },
		{ providerId: "opencode-go", baseUrl: "https://opencode.example/go" },
		{ providerId: "opencode-zen", baseUrl: "https://opencode.example/zen/v1/" },
		{ providerId: "vllm", baseUrl: "http://vllm.example:8000/v1" },
		{ providerId: "coreweave", baseUrl: "https://gateway.example/v1" },
		{ providerId: "gmi-cloud", baseUrl: "https://gateway.example/v1/" },
	] as const;
	for (const { providerId, baseUrl } of cases) {
		const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === providerId);
		if (!descriptor) throw new Error(`Missing descriptor for ${providerId}`);
		const config = { apiKey: "cache-test-key", baseUrl };
		const options = descriptor.createModelManagerOptions(config);
		expect(resolveModelCacheProviderId(providerId, config)).toBe(options.cacheProviderId ?? providerId);
	}
});

test("a manager that pins its cache id writes the key the startup read names at any endpoint", () => {
	// The registry reads a provider's startup cache at resolveModelCacheProviderId(provider,
	// { baseUrl }) with the configured base URL, which may lack the `/v1` a manager appends.
	// Credential-scoped providers key by their credential too, which startup does not read.
	const mismatches: string[] = [];
	for (const descriptor of PROVIDER_DESCRIPTORS) {
		if (isCredentialScopedModelCacheProvider(descriptor.providerId)) continue;
		for (const baseUrl of [undefined, "https://gateway.example", "https://gateway.example/v1"]) {
			const written = descriptor.createModelManagerOptions({ baseUrl }).cacheProviderId;
			if (written === undefined) continue;
			const read = resolveModelCacheProviderId(descriptor.providerId, { baseUrl });
			if (written !== read) mismatches.push(`${descriptor.providerId} at ${baseUrl}: ${written} != ${read}`);
		}
	}
	expect(mismatches).toEqual([]);
});

test("LiteLLM cache scope isolates credentials on the same proxy", () => {
	const accountA = resolveModelCacheProviderId("litellm", {
		apiKey: "sk-team-a",
		baseUrl: "https://proxy.example/team/v1",
	});
	expect(accountA).toBe(
		resolveModelCacheProviderId("litellm", { apiKey: "sk-team-a", baseUrl: "https://proxy.example/team/v1/" }),
	);
	expect(accountA).not.toBe(
		resolveModelCacheProviderId("litellm", { apiKey: "sk-team-b", baseUrl: "https://proxy.example/team/v1" }),
	);
	expect(accountA).not.toBe(
		resolveModelCacheProviderId("litellm", { apiKey: "sk-team-a", baseUrl: "https://proxy.example/other/v1" }),
	);
	expect(accountA).not.toContain("sk-team-a");
});

test("Muse Code cache scope changes with subscription credentials and endpoints", () => {
	const accountA = resolveModelCacheProviderId("muse-code", {
		apiKey: "account-a-key",
		baseUrl: "https://api.meta.ai/v1",
	});
	expect(accountA).not.toBe(
		resolveModelCacheProviderId("muse-code", {
			apiKey: "account-b-key",
			baseUrl: "https://api.meta.ai/v1",
		}),
	);
	expect(accountA).not.toBe(
		resolveModelCacheProviderId("muse-code", {
			apiKey: "account-a-key",
			baseUrl: "https://proxy.example/meta/v1",
		}),
	);
});

test("canonical-reference consumers invalidate pre-isolation cache rows", () => {
	for (const providerId of ["siliconflow", "siliconflow-cn"]) {
		expect(resolveModelCacheProviderId(providerId)).toBe(`${providerId}:models-v1`);
	}
	// GMI Cloud's namespace follows its endpoint, and reads neither earlier namespace.
	const gmi = resolveModelCacheProviderId("gmi-cloud");
	expect(["gmi-cloud", "gmi-cloud:models-v1"]).not.toContain(gmi);
	expect(resolveModelCacheProviderId("gmi-cloud", { baseUrl: "https://api.gmi-serving.com/v1/" })).toBe(gmi);
	expect(resolveModelCacheProviderId("gmi-cloud", { baseUrl: "https://gateway.example/v1" })).not.toBe(gmi);
});

test("ollama cache scope preserves reverse-proxy path prefixes", () => {
	const teamA = resolveModelCacheProviderId("ollama", { baseUrl: "https://proxy.example/team-a/v1/" });
	expect(teamA).toBe(resolveModelCacheProviderId("ollama", { baseUrl: "https://proxy.example/team-a" }));
	expect(teamA).toBe(resolveModelCacheProviderId("ollama", { baseUrl: "https://proxy.example/team-a/" }));
	expect(teamA).not.toBe(resolveModelCacheProviderId("ollama", { baseUrl: "https://proxy.example/team-b/v1" }));
});

test("cursor cache scope isolates account catalogs without exposing credentials", () => {
	const accountA = resolveModelCacheProviderId("cursor", {
		apiKey: "cursor-account-a",
		baseUrl: "https://api2.cursor.sh/",
	});
	expect(accountA).toBe(
		resolveModelCacheProviderId("cursor", {
			apiKey: "cursor-account-a",
			baseUrl: "https://api2.cursor.sh",
		}),
	);
	expect(accountA).not.toBe(
		resolveModelCacheProviderId("cursor", {
			apiKey: "cursor-account-b",
			baseUrl: "https://api2.cursor.sh",
		}),
	);
	expect(accountA).not.toBe(
		resolveModelCacheProviderId("cursor", {
			apiKey: "cursor-account-a",
			baseUrl: "https://cursor-proxy.example",
		}),
	);
	expect(accountA).not.toContain("cursor-account-a");
	expect(accountA).not.toContain("api2.cursor.sh");
});

test("cursor cache scope survives access-token refresh for the same account", () => {
	const jwt = (claims: Record<string, unknown>): string =>
		`${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
	const scope = (apiKey: string): string =>
		resolveModelCacheProviderId("cursor", { apiKey, baseUrl: "https://api2.cursor.sh" });
	const before = scope(jwt({ sub: "auth0|user_a", exp: 1_900_000_000, iat: 1_800_000_000 }));
	expect(scope(jwt({ sub: "auth0|user_a", exp: 1_900_086_400, iat: 1_800_086_400 }))).toBe(before);
	expect(scope(jwt({ sub: "auth0|user_b", exp: 1_900_000_000, iat: 1_800_000_000 }))).not.toBe(before);
});

test("Kimi Code cache scope survives access-token refresh for the same account", () => {
	const jwt = (claims: Record<string, unknown>): string =>
		`${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
	const scope = (apiKey: string): string => resolveModelCacheProviderId("kimi-code", { apiKey });
	const before = scope(jwt({ sub: "user-a", jti: "token-1", exp: 1_900_000_000, iat: 1_800_000_000 }));
	expect(scope(jwt({ sub: "user-a", jti: "token-2", exp: 1_900_086_400, iat: 1_800_086_400 }))).toBe(before);
	expect(scope(jwt({ sub: "user-b", jti: "token-1", exp: 1_900_000_000, iat: 1_800_000_000 }))).not.toBe(before);
	expect(before).not.toContain("user-a");
});

test("Codex cache scope follows a gateway baseUrl but keeps the official namespace (#13830)", () => {
	const official = resolveModelCacheProviderId("openai-codex");
	// Pre-existing official caches stay readable whether or not the registry passes the bundled baseUrl.
	expect(resolveModelCacheProviderId("openai-codex", { baseUrl: "https://chatgpt.com/backend-api/" })).toBe(official);
	const gateway = openaiCodexModelManagerOptions({ baseUrl: "https://codex-proxy.example/backend-api" });
	expect(gateway.cacheProviderId).toBe(
		resolveModelCacheProviderId("openai-codex", { baseUrl: "https://codex-proxy.example/backend-api/" }),
	);
	expect(gateway.cacheProviderId).not.toBe(official);
});
