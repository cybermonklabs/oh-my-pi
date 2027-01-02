import { describe, expect, it } from "bun:test";
import {
	type LegacyConfiguredEntry,
	type LegacyReferenceClassEntry,
	configuredHeaderScope,
	fullKeyCredentialScope,
	hasFullKeyCredentialScope,
	legacyConfiguredCacheProviderIds,
	legacyReferenceClassCacheProviderIds,
	normalizeListingRoute,
	referenceClassCacheProviderId,
	resolveConfiguredListCacheProviderId,
	resolveEndpointModelCacheProviderId,
	resolveModelCacheProviderId,
	resolveOllamaModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";

const ROUTE = "https://gateway.example.test/team/v1";

describe("normalizeListingRoute", () => {
	it("drops userinfo, query, fragment, trailing slash, host case and the default port", () => {
		const spellings = [
			"https://gateway.example.test/team/v1",
			"https://gateway.example.test/team/v1/",
			"https://user:secret@gateway.example.test/team/v1",
			"https://gateway.example.test/team/v1?key=abc",
			"https://gateway.example.test/team/v1#models",
			"  https://GATEWAY.example.test:443/team/v1//  ",
		];
		for (const spelling of spellings) expect(normalizeListingRoute(spelling)).toBe(ROUTE);
	});

	it("keeps the path, scheme and a non-default port", () => {
		expect(normalizeListingRoute("https://gateway.example.test/team")).not.toBe(ROUTE);
		expect(normalizeListingRoute("http://gateway.example.test/team/v1")).not.toBe(ROUTE);
		expect(normalizeListingRoute("https://gateway.example.test:8443/team/v1")).not.toBe(ROUTE);
	});
});

describe("configuredHeaderScope", () => {
	it("is empty without headers and ignores name case and order", () => {
		expect(configuredHeaderScope(undefined)).toBe("");
		expect(configuredHeaderScope({})).toBe("");
		const scope = configuredHeaderScope({ "X-Tenant": "a", Accept: "json" });
		expect(scope).toMatch(/^:headers=[0-9a-z]+$/);
		expect(configuredHeaderScope({ accept: "json", "x-tenant": "a" })).toBe(scope);
		expect(configuredHeaderScope({ accept: "json", "x-tenant": "b" })).not.toBe(scope);
	});
});

describe("resolveConfiguredListCacheProviderId", () => {
	const base = {
		routes: ["http://127.0.0.1:8080/v1", "http://127.0.0.1:8081/v1"],
		servingBase: "http://127.0.0.1:8080/v1",
		api: "openai-completions",
	};
	const id = resolveConfiguredListCacheProviderId("local:openai-models-list-context-v10", base);

	it("names the adapter namespace and the cfg-v1 tag, and is stable for equal inputs", () => {
		expect(id).toMatch(/^local:openai-models-list-context-v10:cfg-v1:[0-9a-z]+$/);
		expect(resolveConfiguredListCacheProviderId("local:openai-models-list-context-v10", { ...base })).toBe(id);
		const respelled = { ...base, routes: ["http://127.0.0.1:8080/v1/", "http://u:p@127.0.0.1:8081/v1?x=1"] };
		expect(resolveConfiguredListCacheProviderId("local:openai-models-list-context-v10", respelled)).toBe(id);
	});

	it("changes with the route order, a route, the serving base, the API and the literal header scope", () => {
		const ns = "local:openai-models-list-context-v10";
		const variants = [
			{ ...base, routes: [...base.routes].reverse() },
			{ ...base, routes: [base.routes[0]!] },
			{ ...base, routes: ["http://127.0.0.1:8080/v2", base.routes[1]!] },
			{ ...base, servingBase: "http://127.0.0.1:9090/v1" },
			{ ...base, servingBase: undefined },
			{ ...base, api: "openai-responses" },
			{ ...base, api: undefined },
		];
		const ids = variants.map(variant => resolveConfiguredListCacheProviderId(ns, variant));
		for (const variantId of ids) expect(variantId).not.toBe(id);
		expect(new Set(ids).size).toBe(ids.length);
		const headerScope = configuredHeaderScope({ "x-tenant": "a" });
		const headed = resolveConfiguredListCacheProviderId(ns, { ...base, headerScope });
		expect(headed).toBe(`${ns}:cfg-v1${headerScope}:${id.slice(id.lastIndexOf(":") + 1)}`);
	});

	it("appends only an approved credential scope", () => {
		const ns = "local:openai-models-list-context-v10";
		const keyed = resolveConfiguredListCacheProviderId(ns, { ...base, credentialScope: "abc123" });
		expect(keyed).toBe(`${id}:abc123`);
		expect(resolveConfiguredListCacheProviderId(ns, { ...base, credentialScope: "" })).toBe(id);
	});
});

describe("referenceClassCacheProviderId", () => {
	const id = referenceClassCacheProviderId("acme", "endpoint-v4", { route: ROUTE });

	it("puts the tag, API scope and header scope before the hash", () => {
		expect(id).toMatch(/^acme:endpoint-v4:[0-9a-z]+$/);
		const headerScope = configuredHeaderScope({ "x-tenant": "a" });
		const scoped = referenceClassCacheProviderId("google", "endpoint-v4", {
			route: ROUTE,
			apis: ["vertex", "gemini"],
			headerScope,
		});
		expect(scoped).toMatch(new RegExp(`^google:endpoint-v4:apis=gemini,vertex${headerScope}:[0-9a-z]+$`));
	});

	it("separates routes that the native helper would merge, and sources", () => {
		expect(
			referenceClassCacheProviderId("acme", "endpoint-v4", { route: "https://gateway.example.test/team" }),
		).not.toBe(id);
		const runtimeA = referenceClassCacheProviderId("acme", "runtime-v4", { route: ROUTE, source: "ext-a" });
		const runtimeB = referenceClassCacheProviderId("acme", "runtime-v4", { route: ROUTE, source: "ext-b" });
		expect(runtimeA).not.toBe(runtimeB);
		expect(referenceClassCacheProviderId("acme", "endpoint-v4", { route: `${ROUTE}/?x=1` })).toBe(id);
	});

	it("keeps a pinned literal's scope and adds a full-key scope only as a suffix", () => {
		const pinned = referenceClassCacheProviderId("acme", "vendor-anthropic-v2", {
			route: ROUTE,
			pinnedLiteral: "sk-a",
		});
		const otherPinned = referenceClassCacheProviderId("acme", "vendor-anthropic-v2", {
			route: ROUTE,
			pinnedLiteral: "sk-b",
		});
		const unpinned = referenceClassCacheProviderId("acme", "vendor-anthropic-v2", { route: ROUTE });
		expect(pinned).not.toBe(otherPinned);
		expect(pinned).not.toBe(unpinned);
		const keyed = referenceClassCacheProviderId("acme", "vendor-anthropic-v2", {
			route: ROUTE,
			credentialScope: "k1",
		});
		expect(keyed).toBe(`${unpinned}:k1`);
	});

	it("never equals the earlier class's name for the same inputs", () => {
		const old = legacyReferenceClassCacheProviderIds({
			kind: "runtime",
			provider: "acme",
			baseUrl: ROUTE,
			configuredKey: "",
			source: "ext-a",
		});
		expect(old).toHaveLength(1);
		expect(referenceClassCacheProviderId("acme", "runtime-v4", { route: ROUTE, source: "ext-a" })).not.toBe(old[0]);
	});
});

describe("fullKeyCredentialScope", () => {
	const families = [
		"subq",
		"muse-code",
		"otari",
		"arkanecloud",
		"neuralwatt",
		"bifrost",
		"refuseless",
		"verda",
		"fireworks-nexus",
		"singularityapi-dev",
		"singularityapi-tech",
		"modal",
		"litellm",
		"opencode-go",
		"opencode-zen",
		"github-copilot",
		"openrouter",
	];

	it("is the hash segment the family's own full-key helper computes for the same key and route", () => {
		for (const provider of families) {
			const route = "https://proxy.example.test/v1";
			const helper = resolveModelCacheProviderId(provider, { apiKey: "sk-live-a", baseUrl: route });
			const scope = fullKeyCredentialScope(provider, "sk-live-a", route);
			expect(scope, provider).toBe(helper.slice(helper.lastIndexOf(":") + 1));
			expect(fullKeyCredentialScope(provider, "sk-live-b", route), provider).not.toBe(scope);
		}
	});

	it("names exactly the full-key helper families", () => {
		for (const provider of families) expect(hasFullKeyCredentialScope(provider), provider).toBe(true);
		for (const provider of ["stencil", "kimi-code", "kiro", "cursor", "anthropic", "acme"]) {
			expect(hasFullKeyCredentialScope(provider), provider).toBe(false);
		}
	});

	it("gives no scope without a key or for a subject, login or unknown helper", () => {
		expect(fullKeyCredentialScope("litellm", "", "https://proxy.example.test/v1")).toBeUndefined();
		for (const provider of ["stencil", "kimi-code", "kimi-code-global", "kiro", "cursor", "anthropic", "acme"]) {
			expect(
				fullKeyCredentialScope(provider, "sk-live-a", "https://proxy.example.test/v1"),
				provider,
			).toBeUndefined();
		}
	});
});

describe("legacyConfiguredCacheProviderIds", () => {
	it("reproduces the earlier configured namespaces exactly", () => {
		const cases: Array<[LegacyConfiguredEntry, string]> = [
			[{ provider: "p", discoveryType: "openai-models-list" }, "p:openai-models-list-context-v10"],
			[
				{ provider: "p", discoveryType: "openai-models-list", injectV1: false },
				"p:openai-models-list-bare-context-v10",
			],
			[
				{ provider: "p", discoveryType: "openai-models-list", advertisedReasoning: false },
				"p:openai-models-list-advertised-off-context-v10",
			],
			[
				{ provider: "p", discoveryType: "openai-models-list", injectV1: false, advertisedReasoning: false },
				"p:openai-models-list-bare-advertised-off-context-v10",
			],
			[{ provider: "p", discoveryType: "openai-models-list", injectV1: true }, "p:openai-models-list-context-v10"],
			[{ provider: "p", discoveryType: "proxy" }, "p:proxy-v2-context-v8"],
			[
				{ provider: "p", discoveryType: "proxy", advertisedReasoning: false },
				"p:proxy-v2-advertised-off-context-v8",
			],
			[{ provider: "p", discoveryType: "lm-studio" }, "p:lm-studio-context-v2"],
			[
				{ provider: "p", discoveryType: "lm-studio", advertisedReasoning: false },
				"p:lm-studio-advertised-off-context-v2",
			],
			[{ provider: "p", discoveryType: "litellm" }, "p:litellm-rich-v13"],
			[{ provider: "p", discoveryType: "litellm", advertisedReasoning: false }, "p:litellm-rich-v13"],
		];
		for (const [entry, expected] of cases) expect(legacyConfiguredCacheProviderIds(entry)).toEqual([expected]);
	});

	it("never names the bare provider id, an Ollama id or a vendor-protocol entry's list", () => {
		for (const discoveryType of ["ollama", "llama.cpp", "openrouter", "apple", "unknown"]) {
			expect(legacyConfiguredCacheProviderIds({ provider: "anthropic", discoveryType }), discoveryType).toEqual([]);
		}
		const vendor = { provider: "p", discoveryType: "openai-models-list", vendorProtocol: "anthropic" };
		expect(legacyConfiguredCacheProviderIds(vendor)).toEqual([]);
		for (const discoveryType of ["openai-models-list", "proxy", "lm-studio", "litellm"]) {
			for (const id of legacyConfiguredCacheProviderIds({ provider: "anthropic", discoveryType })) {
				expect(id).not.toBe("anthropic");
				expect(id).not.toContain("ollama-models");
			}
		}
	});
});

describe("legacyReferenceClassCacheProviderIds", () => {
	const headers = { "X-Tenant": "a" };

	it("matches the calls the earlier builders made", () => {
		expect(
			legacyReferenceClassCacheProviderIds({
				kind: "runtime",
				provider: "acme",
				baseUrl: ROUTE,
				configuredKey: "ACME_KEY",
				source: "ext-a",
			}),
		).toEqual([
			resolveEndpointModelCacheProviderId("acme", "runtime-v3", {
				baseUrl: ROUTE,
				apiKey: "ACME_KEY",
				source: "ext-a",
			}),
		]);
		expect(
			legacyReferenceClassCacheProviderIds({
				kind: "endpoint",
				namespace: "google:models-v1",
				baseUrl: ROUTE,
				configuredKey: "!key-cmd",
				apis: ["vertex", "gemini"],
				headers,
			}),
		).toEqual([
			resolveEndpointModelCacheProviderId(
				"google:models-v1",
				`endpoint-v3:apis=gemini,vertex${configuredHeaderScope(headers)}`,
				{ baseUrl: ROUTE, apiKey: "!key-cmd" },
			),
		]);
		expect(
			legacyReferenceClassCacheProviderIds({
				kind: "pi-native",
				provider: "acme",
				baseUrl: ROUTE,
				configuredKey: "k",
			}),
		).toEqual([resolveEndpointModelCacheProviderId("acme", "pi-native-v1", { baseUrl: ROUTE, apiKey: "k" })]);
		expect(
			legacyReferenceClassCacheProviderIds({
				kind: "vendor",
				provider: "acme",
				vendorProtocol: "anthropic",
				baseUrl: ROUTE,
				configuredKey: "ACME_KEY",
				injectV1: false,
				advertisedReasoning: false,
				headers,
			}),
		).toEqual([
			resolveEndpointModelCacheProviderId(
				"acme:openai-models-list-bare-advertised-off-context-v10",
				`vendor-anthropic-v1${configuredHeaderScope(headers)}`,
				{ baseUrl: ROUTE, apiKey: "ACME_KEY" },
			),
		]);
	});

	it("names an unnamed source's runtime list as the earlier builder did", () => {
		expect(
			legacyReferenceClassCacheProviderIds({
				kind: "runtime",
				provider: "acme",
				baseUrl: ROUTE,
				configuredKey: "k",
			}),
		).toEqual([resolveEndpointModelCacheProviderId("acme", "runtime-v3", { baseUrl: ROUTE, apiKey: "k" })]);
		expect(
			legacyReferenceClassCacheProviderIds({
				kind: "runtime",
				provider: "acme",
				baseUrl: ROUTE,
				configuredKey: "k",
				source: "",
			}),
		).not.toEqual([resolveEndpointModelCacheProviderId("acme", "runtime-v3", { baseUrl: ROUTE, apiKey: "k" })]);
	});

	it("keeps the current Stencil gateway namespace", () => {
		expect(legacyReferenceClassCacheProviderIds({ kind: "pi-native", provider: "stencil", baseUrl: ROUTE })).toEqual(
			[],
		);
	});

	it("reproduces golden earlier names", () => {
		const golden: Array<[LegacyReferenceClassEntry, string]> = [
			[
				{ kind: "runtime", provider: "acme", baseUrl: ROUTE, configuredKey: "ACME_KEY", source: "ext-a" },
				"acme:runtime-v3:1qjbi1nprmzyu",
			],
			[
				{ kind: "endpoint", namespace: "acme", baseUrl: ROUTE, configuredKey: "", headers },
				"acme:endpoint-v3:headers=2x59ma3rutj2b:3thi5tea7gfbf",
			],
			[
				{ kind: "pi-native", provider: "acme", baseUrl: ROUTE, configuredKey: "k" },
				"acme:pi-native-v1:2wvbgji40y0w3",
			],
			[
				{
					kind: "vendor",
					provider: "acme",
					vendorProtocol: "anthropic",
					baseUrl: ROUTE,
					configuredKey: "ACME_KEY",
				},
				"acme:openai-models-list-context-v10:vendor-anthropic-v1:ffc476b7jruo",
			],
		];
		const received = golden.map(([entry]) => legacyReferenceClassCacheProviderIds(entry));
		expect([...received, [configuredHeaderScope(headers)]]).toEqual([
			...golden.map(([, expected]) => [expected]),
			[":headers=2x59ma3rutj2b"],
		]);
	});
});

describe("resolveOllamaModelCacheProviderId", () => {
	it("keeps the address-only id without headers or a bound key", () => {
		const id = resolveOllamaModelCacheProviderId("ollama", "http://127.0.0.1:11434/v1");
		expect(id).toMatch(/^ollama:ollama-models-v1:[0-9a-z]+$/);
		expect(resolveOllamaModelCacheProviderId("ollama", "http://127.0.0.1:11434/v1", {})).toBe(id);
		expect(resolveModelCacheProviderId("ollama", { baseUrl: "http://127.0.0.1:11434" })).toBe(id);
	});

	it("moves literal headers and a bound key to the exclusive v2 namespace", () => {
		const hash = resolveOllamaModelCacheProviderId("ollama", "http://127.0.0.1:11434").split(":").at(-1);
		const headerScope = configuredHeaderScope({ authorization: "Bearer literal" });
		expect(resolveOllamaModelCacheProviderId("ollama", "http://127.0.0.1:11434", { headerScope })).toBe(
			`ollama:ollama-models-v2${headerScope}:${hash}`,
		);
		expect(resolveOllamaModelCacheProviderId("ollama", "http://127.0.0.1:11434", { credentialScope: "k1" })).toBe(
			`ollama:ollama-models-v2:${hash}:k1`,
		);
	});
});
