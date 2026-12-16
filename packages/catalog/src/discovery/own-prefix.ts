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
	 * is listed only that way. A route to an id the endpoint does not list is dropped, so that
	 * effort is sent under the row's own wire id, as the collapse drops a route to a member a
	 * listing lacks. An alias whose target the endpoint does not list is not offered.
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
			...(thinking && routingChanged && { thinking: { ...thinking, effortRouting: listedRouting } }),
		};
	}
}
