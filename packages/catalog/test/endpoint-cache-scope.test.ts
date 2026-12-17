/**
 * A provider's bare cache id is the namespace of its own endpoints. Discovery at another endpoint
 * writes that endpoint's own namespace, and rows an older release left in the bare namespace with
 * another endpoint's root are not offered at the vendor.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import {
	type ModelManagerOptions,
	type ModelRefreshStrategy,
	resolveProviderModels,
} from "@oh-my-pi/pi-catalog/model-manager";
import {
	anthropicModelManagerOptions,
	googleModelManagerOptions,
	PROVIDER_DESCRIPTORS,
	resolveModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import type { Api, FetchImpl } from "@oh-my-pi/pi-catalog/types";

const GATEWAY = "https://old-gateway.example";
const STRATEGIES = ["offline", "online-if-uncached"] as const;

async function withCacheDb(run: (cacheDbPath: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-endpoint-cache-"));
	try {
		await run(path.join(dir, "models.db"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

/** Serves one provider's model list; the shared catalog is down, and `endpoint.down` fails the list. */
function listing(body: unknown, endpoint = { down: false }): FetchImpl {
	return async input => {
		if (new URL(String(input)).host === "catalog.stencil.so") return Response.json({}, { status: 503 });
		if (endpoint.down) throw new Error("endpoint down");
		return Response.json(body);
	};
}

interface CacheCase {
	readonly provider: string;
	readonly id: string;
	readonly vendorRoot: string;
	readonly gatewayRoot: string;
	options(baseUrl: string | undefined, fetch: FetchImpl): ModelManagerOptions<Api>;
	list(id: string): unknown;
}

const CASES: readonly CacheCase[] = [
	{
		provider: "anthropic",
		id: "claude-old-gateway-only",
		vendorRoot: "https://api.anthropic.com/v1",
		gatewayRoot: GATEWAY,
		options: (baseUrl, fetch) =>
			anthropicModelManagerOptions({ apiKey: "k", baseUrl, fetch }) as ModelManagerOptions<Api>,
		list: id => ({ data: [{ id, display_name: id }] }),
	},
	{
		provider: "google",
		id: "gemini-old-gateway-only",
		vendorRoot: "https://generativelanguage.googleapis.com/v1beta",
		gatewayRoot: `${GATEWAY}/v1beta`,
		options: (baseUrl, fetch) =>
			googleModelManagerOptions({ apiKey: "k", baseUrl, fetch }) as ModelManagerOptions<Api>,
		list: id => ({
			models: [{ name: `models/${id}`, displayName: id, supportedGenerationMethods: ["generateContent"] }],
		}),
	},
];

/** The manager as a release before endpoint-scoped keys built it: every endpoint on the bare id. */
function unscoped(options: ModelManagerOptions<Api>, cacheDbPath: string): ModelManagerOptions<Api> {
	const { cacheBaseUrl: _endpointKey, ...rest } = options;
	return { ...rest, cacheDbPath };
}

describe("a provider's bare cache answers only for its own endpoints", () => {
	test.each(
		CASES.flatMap(entry =>
			STRATEGIES.map(strategy => ({ entry, strategy, name: `${entry.provider} (${strategy})` })),
		),
	)(
		"a gateway listing an older release cached under the bare id is not offered at the vendor: $name",
		async ({ entry, strategy }) => {
			await withCacheDb(async cacheDbPath => {
				const written = await resolveProviderModels(
					unscoped(entry.options(entry.gatewayRoot, listing(entry.list(entry.id))), cacheDbPath),
					"online",
				);
				expect(written.models.some(model => model.id === entry.id && model.baseUrl === entry.gatewayRoot)).toBe(
					true,
				);
				expect(readModelCache(entry.provider, 3_600_000, Date.now, cacheDbPath)).not.toBeNull();

				const vendor = await resolveProviderModels(
					{ ...entry.options(undefined, listing({}, { down: true })), cacheDbPath },
					strategy as ModelRefreshStrategy,
				);
				expect({
					gatewayOnly: vendor.models.some(model => model.id === entry.id),
					gatewayRoots: vendor.models.filter(model => model.baseUrl === entry.gatewayRoot).length,
				}).toEqual({ gatewayOnly: false, gatewayRoots: 0 });
			});
		},
	);

	test.each(CASES.map(entry => ({ entry, name: entry.provider })))(
		"a vendor listing an older release cached under the bare id stays readable: $name",
		async ({ entry }) => {
			await withCacheDb(async cacheDbPath => {
				const probe = `${entry.provider}-vendor-probe`;
				await resolveProviderModels(
					unscoped(entry.options(undefined, listing(entry.list(probe))), cacheDbPath),
					"online",
				);
				const before = readModelCache(entry.provider, 3_600_000, Date.now, cacheDbPath);
				const vendor = await resolveProviderModels(
					{ ...entry.options(undefined, listing({}, { down: true })), cacheDbPath },
					"offline",
				);
				expect({
					probe: vendor.models.find(model => model.id === probe)?.baseUrl,
					fingerprint: readModelCache(entry.provider, 3_600_000, Date.now, cacheDbPath)?.staticFingerprint,
				}).toEqual({ probe: entry.vendorRoot, fingerprint: before?.staticFingerprint });
			});
		},
	);

	test("dropping another endpoint's cached rows is logged once per cache read", async () => {
		await withCacheDb(async cacheDbPath => {
			const entry = CASES[0];
			await resolveProviderModels(
				unscoped(entry.options(entry.gatewayRoot, listing(entry.list(entry.id))), cacheDbPath),
				"online",
			);
			const records: { level: string; message: string; context: unknown }[] = [];
			logger.setLogForwarder({
				emit: event => records.push({ level: event.level, message: event.message, context: event.context }),
				flush: () => {},
			});
			try {
				await resolveProviderModels(
					{ ...entry.options(undefined, listing({}, { down: true })), cacheDbPath },
					"offline",
				);
			} finally {
				logger.setLogForwarder(undefined);
			}
			const warnings = records.filter(record => record.level === "warn");
			const dropped = warnings.filter(entryWarning => entryWarning.message.includes("another endpoint"));
			expect(dropped).toHaveLength(1);
			expect(dropped[0].context).toEqual({
				provider: entry.provider,
				cacheProviderId: entry.provider,
				models: [{ id: entry.id, baseUrl: entry.gatewayRoot }],
			});
		});
	});

	test("every provider's manager caches a configured endpoint apart from its vendor", () => {
		const bare: string[] = [];
		for (const descriptor of PROVIDER_DESCRIPTORS) {
			// A provider whose own namespace is the bare id at every endpoint (seed rows with no
			// endpoint of their own) is the resolver's decision, not a manager that drops the URL.
			if (
				resolveModelCacheProviderId(descriptor.providerId, { baseUrl: `${GATEWAY}/v1` }) === descriptor.providerId
			) {
				continue;
			}
			const options = descriptor.createModelManagerOptions({ apiKey: "k", baseUrl: `${GATEWAY}/v1` });
			const cacheProviderId =
				options.cacheProviderId ??
				(options.cacheBaseUrl === undefined
					? descriptor.providerId
					: resolveModelCacheProviderId(descriptor.providerId, { baseUrl: options.cacheBaseUrl }));
			if (cacheProviderId === descriptor.providerId) bare.push(descriptor.providerId);
		}
		expect(bare).toEqual([]);
	});
});
