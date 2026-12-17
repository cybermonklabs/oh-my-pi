import { isProviderCatalogEndpointUrl } from "../compat/catalog-endpoint";
import { seedModels } from "../compat/providers";
import { getBundledModel, getBundledModels, isGeneratedProvider } from "../models";
import { toModelSpec } from "../provider-models/bundled-references";
import type { Api, ModelSpec, ThinkingConfig } from "../types";

type EffortRouting = NonNullable<ThinkingConfig["effortRouting"]>;

/** Whether a generated provider's bundled catalog names its models under its own prefix. */
const ownPrefixedCatalogs = new Map<string, boolean>();

/**
 * The id a listing under a generated provider's own prefix
 * (`anthropic/claude-opus-5-5`, as a proxy in front of the provider lists it)
 * names without that prefix, or undefined. Discovery maps such a listing as it
 * maps the bare one, so it is the same model. A provider whose catalog ids carry
 * its name (`groq/compound`) lists them that way on purpose.
 */
export function bareListingId(provider: string, listedId: string): string | undefined {
	const prefix = `${provider}/`;
	if (!listedId.startsWith(prefix) || listedId.length === prefix.length || !isGeneratedProvider(provider)) {
		return undefined;
	}
	let ownPrefixed = ownPrefixedCatalogs.get(provider);
	if (ownPrefixed === undefined) {
		ownPrefixed = getBundledModels(provider).some(model => model.id.startsWith(prefix));
		ownPrefixedCatalogs.set(provider, ownPrefixed);
	}
	return ownPrefixed ? undefined : listedId.slice(prefix.length);
}

/** These managers use seedsServedAt to reconcile authored seeds with their endpoint's listing. */
const listedSeedProviders: Record<string, true> = {
	openai: true,
	commandcode: true,
	"opencode-zen": true,
	"opencode-go": true,
};
const seedIdSets = new Map<string, ReadonlySet<string>>();

/** Seed rows that only the endpoint (not the bundle or the shared catalog) may offer. */
export function listedOnlySeedIds(provider: string, baseUrl: string | undefined): ReadonlySet<string> | undefined {
	if (listedSeedProviders[provider] !== true) return undefined;
	if (baseUrl === undefined || isProviderCatalogEndpointUrl(provider, baseUrl)) return undefined;
	let ids = seedIdSets.get(provider);
	if (ids === undefined) {
		ids = new Set(seedModels(provider).map(seed => seed.id));
		seedIdSets.set(provider, ids);
	}
	return ids.size === 0 ? undefined : ids;
}

/**
 * The authored seed rows a provider's discovery appends after its listing, as served
 * at `baseUrl`. At the provider's own endpoint every seed is served, listed or not. An
 * endpoint redirected away from it (a proxy) serves a seed only when its wire id (its
 * own id, or an alias's target) is a row discovered from that endpoint's listing, and
 * the seed is sent as that row is: under the provider's prefix when listed that way.
 */
export function seedsServedAt<TApi extends Api>(
	provider: string,
	baseUrl: string | undefined,
	seeds: readonly ModelSpec<TApi>[],
	discovered: readonly ModelSpec<TApi>[],
): ModelSpec<TApi>[] {
	if (baseUrl === undefined || isProviderCatalogEndpointUrl(provider, baseUrl)) return [...seeds];
	const wireIds = new Map(discovered.map(row => [row.id, row.requestModelId ?? row.id]));
	return seeds.flatMap(seed => {
		const target = seed.requestModelId ?? seed.id;
		const wireId = wireIds.get(target);
		if (wireId === undefined) return [];
		return [wireId === target ? seed : { ...seed, requestModelId: wireId }];
	});
}

/**
 * The rows a provider's discovery reads, one listing at a time. Every fetcher
 * maps its listings through {@link ListingRoster.add}, so a listing under the
 * provider's own prefix reaches the mapper under its bare id, as the bare listing
 * does, and a model listed both ways keeps its bare listing in either order.
 * {@link ListingRoster.rows} then sends each row only under ids the endpoint listed.
 */
export class ListingRoster<TApi extends Api> {
	readonly #rows = new Map<string, ModelSpec<TApi>>();
	readonly #prefixed = new Set<string>();
	/** The id the endpoint listed for each kept row. */
	readonly #rowListings = new Map<string, string>();
	/** Every id the endpoint listed, by its bare id: as it was listed, bare when it was listed both ways. */
	readonly #listed = new Map<string, string>();

	/** `keep` picks which of two listings of one id stays: the last (the default) or the first. */
	constructor(
		readonly provider: string,
		readonly keep: "first" | "last" = "last",
	) {}

	/** Maps one listing by its bare id (`id`); `listedId` is the id the endpoint listed, for its wire. */
	add(listedId: string, map: (id: string, listedId: string) => ModelSpec<TApi> | null | undefined): void {
		const bareId = bareListingId(this.provider, listedId);
		if (bareId === undefined || !this.#listed.has(bareId)) this.#listed.set(bareId ?? listedId, listedId);
		const row = map(bareId ?? listedId, listedId);
		if (!row || typeof row.id !== "string" || row.id.length === 0) return;
		const prefixed = bareId !== undefined;
		if (this.#rows.has(row.id)) {
			const heldPrefixed = this.#prefixed.has(row.id);
			if (prefixed && !heldPrefixed) return;
			if (this.keep === "first" && prefixed === heldPrefixed) return;
		}
		if (prefixed) this.#prefixed.add(row.id);
		else this.#prefixed.delete(row.id);
		this.#rows.set(row.id, row);
		this.#rowListings.set(row.id, listedId);
	}

	/**
	 * The rows kept, each sent only under ids the endpoint listed. A row listed under the
	 * provider's prefix is sent under that id. Every other wire id a row carries, its routed
	 * effort variants and an authored alias's target (`gpt-5.6-sol-pro` sends `gpt-5.6-sol`),
	 * goes out as the endpoint lists it: bare when it is listed bare, under the prefix when it
	 * is listed only that way. An effort routed to an id the endpoint does not list is not
	 * offered, since nothing listed serves it; a row left with no effort does not reason. A
	 * route for `off` to an unlisted id is dropped, so thinking off is sent under the row's
	 * own wire id. An alias whose target the endpoint does not list is not offered.
	 */
	rows(): ModelSpec<TApi>[] {
		const rows: ModelSpec<TApi>[] = [];
		for (const row of this.#rows.values()) {
			const sent = this.#sentAsListed(row);
			if (sent) rows.push(sent);
		}
		return rows;
	}

	/** The id the endpoint listed for `wireId`, bare or under the provider's prefix; undefined when it lists neither. */
	#listedWireId(wireId: string, row: ModelSpec<TApi>): string | undefined {
		const id = bareListingId(this.provider, wireId) ?? wireId;
		return id === row.id ? this.#rowListings.get(row.id) : this.#listed.get(id);
	}

	/** `routing` with each wire id as the endpoint lists it and unlisted ones dropped; `routing` itself when nothing changes. */
	#listedRouting(routing: EffortRouting, row: ModelSpec<TApi>): EffortRouting | undefined {
		const routes = Object.entries(routing);
		const listed = routes.flatMap(([effort, wireId]) => {
			const listedId = wireId === undefined ? undefined : this.#listedWireId(wireId, row);
			return listedId === undefined ? [] : [[effort, listedId] as const];
		});
		if (
			listed.length === routes.length &&
			listed.every(([effort, listedId]) => routing[effort as keyof EffortRouting] === listedId)
		) {
			return routing;
		}
		return listed.length > 0 ? (Object.fromEntries(listed) as EffortRouting) : undefined;
	}

	#sentAsListed(row: ModelSpec<TApi>): ModelSpec<TApi> | undefined {
		// The bundled row supplies what the mapper left out and the model manager would
		// otherwise merge in unchecked: an alias's target and the effort routes.
		const bundled = isGeneratedProvider(this.provider) ? getBundledModel<TApi>(this.provider, row.id) : undefined;
		const authoredTarget = "requestModelId" in row ? row.requestModelId : bundled?.requestModelId;
		const aliasTarget = authoredTarget !== undefined && authoredTarget !== row.id ? authoredTarget : undefined;
		const requestModelId =
			aliasTarget !== undefined
				? this.#listedWireId(aliasTarget, row)
				: this.#prefixed.has(row.id)
					? this.#rowListings.get(row.id)
					: row.requestModelId;
		if (aliasTarget !== undefined && requestModelId === undefined) return undefined;
		const thinking = "thinking" in row ? row.thinking : bundled && toModelSpec(bundled).thinking;
		const routing = thinking?.effortRouting;
		const listedRouting = routing && this.#listedRouting(routing, row);
		const routingChanged = routing !== undefined && listedRouting !== routing;
		if (requestModelId === row.requestModelId && !routingChanged) return row;
		return {
			...row,
			...(requestModelId !== row.requestModelId && { requestModelId }),
			...(thinking && routingChanged && withListedEfforts(row, thinking, routing, listedRouting)),
		};
	}
}

/**
 * The thinking fields of `row` once its effort routes became `listed`: an effort whose
 * route was dropped is no longer offered, and a row left with none does not reason. Such
 * a row trusts only its own thinking, so the model manager neither regrows a dial for it
 * nor takes the catalog's reasoning back.
 */
function withListedEfforts<TApi extends Api>(
	row: ModelSpec<TApi>,
	thinking: ThinkingConfig,
	routing: EffortRouting,
	listed: EffortRouting | undefined,
): Partial<ModelSpec<TApi>> {
	const dropped = new Set(
		Object.keys(routing).filter(effort => listed?.[effort as keyof EffortRouting] === undefined),
	);
	const efforts = thinking.efforts.filter(effort => !dropped.has(effort));
	if (efforts.length === 0) {
		const compat = { ...row.compat, trustExplicitThinkingOnly: true } as ModelSpec<TApi>["compat"];
		return { reasoning: false, thinking: undefined, compat };
	}
	const { defaultLevel, ...rest } = thinking;
	return {
		thinking: {
			...rest,
			efforts,
			effortRouting: listed,
			...(defaultLevel !== undefined && !dropped.has(defaultLevel) && { defaultLevel }),
		},
	};
}
