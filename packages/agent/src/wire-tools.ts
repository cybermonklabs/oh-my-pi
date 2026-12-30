import { type Model, type Tool, toolWireSchema } from "@oh-my-pi/pi-ai";
import type { Dialect } from "@oh-my-pi/pi-ai/dialect";
import { getUpstreamPin } from "@oh-my-pi/pi-catalog/models";
import type { AgentTool } from "./types";

/**
 * The tool half of a committed request head: the exact specs, standby specs, dialect and
 * intent mode requests to one model send until the host commits another. Live tool getters
 * (descriptions over settings, approval rules, schemas over registries) may change at any
 * time; requests read this snapshot instead, so the provider prefix only moves when the host
 * folds a new head.
 */
export interface WireTools {
	/** {@link wireModelKey} of the model the specs were normalized for. */
	readonly modelKey: string;
	readonly tools: readonly Tool[];
	/** Standby definitions a provider that keeps withdrawn tools declared re-declares. */
	readonly standby: readonly Tool[];
	/**
	 * The declared definitions of tools {@link tools} has redefined since (`redefinableTools`): the
	 * provider keeps declaring these, so the cached prefix holds. A full commit clears them.
	 */
	readonly superseded?: readonly Tool[];
	readonly dialect: Dialect | undefined;
	readonly intentTracing: boolean;
	/** Whether {@link tools} ship without descriptions (the catalog rides the system prompt). */
	readonly pruned: boolean;
}

const contentHashes = new WeakMap<object, string>();

function contentHash(value: object): string {
	let hash = contentHashes.get(value);
	if (hash === undefined) {
		hash = Bun.hash(JSON.stringify(value)).toString(36);
		contentHashes.set(value, hash);
	}
	return hash;
}

/**
 * Content hash of a committed tool head or a system prompt: equal hashes, equal bytes on the
 * wire. Memoized per object, so repeated checks of the same head cost a lookup. Both are
 * treated as immutable once committed.
 */
export function wireToolsHash(wire: WireTools): string {
	return contentHash(wire);
}

/** Whether two definitions of a tool serialize the same. */
export function sameToolSpec(left: Tool, right: Tool): boolean {
	return left === right || contentHash(left) === contentHash(right);
}

/**
 * Whether two heads offer the model the same callable tools in the same form, whatever else they
 * keep declared for a provider that carries tool changes.
 */
export function sameActiveTools(left: WireTools, right: WireTools): boolean {
	return (
		left.dialect === right.dialect &&
		left.intentTracing === right.intentTracing &&
		left.pruned === right.pruned &&
		contentHash(left.tools) === contentHash(right.tools)
	);
}

/** {@link wireToolsHash} for system prompt blocks. */
export function systemPromptHash(blocks: readonly string[]): string {
	return contentHash(blocks);
}

/** Identity of the reader a head is rendered for: provider, model and upstream pin. */
export function wireModelKey(model: Model): string {
	return `${model.provider}\u0000${model.id}\u0000${getUpstreamPin(model) ?? ""}`;
}

/** Whether two tool lists match in everything but descriptions (names, schemas, strictness, loading, wire format). */
export function sameToolSchemas(left: readonly Tool[], right: readonly Tool[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		const a = left[index]!;
		const b = right[index]!;
		if (
			a.name !== b.name ||
			a.strict !== b.strict ||
			a.deferLoading !== b.deferLoading ||
			JSON.stringify(a.native) !== JSON.stringify(b.native) ||
			a.customFormat !== b.customFormat ||
			a.customWireName !== b.customWireName ||
			JSON.stringify(a.parameters) !== JSON.stringify(b.parameters)
		) {
			return false;
		}
	}
	return true;
}

/**
 * A tool's wire identity ({@link toolKeyForPrefix}), field by field: name, description, `strict`, `deferLoading`,
 * `customWireName`, the intent mode or function, and by reference the resolved parameters, `customFormat`,
 * `examples` and `native`.
 */
export type ToolKey = readonly [
	name: string,
	description: string,
	strict: string,
	deferLoading: string,
	customWireName: string,
	intent: unknown,
	parameters: object,
	customFormat: object | undefined,
	examples: object | undefined,
	native: object | undefined,
];

/**
 * Cheap per-tool wire-identity key: every field a definition's normalized form reads. The resolved parameters
 * contribute by object identity: the wire-schema memo is stamp-keyed on the parameters object, so identity equals
 * normalized bytes. `customFormat`, `examples` and `native` contribute by reference: they are treated as immutable
 * config (a registry swap replaces the object). A tool that renders its description or schema from live settings
 * (getters) changes its key without a new tools array, so a memo of anything the definitions decide keys on these,
 * not on the array. The fields are compared one by one ({@link sameToolKeys}): a tool whose getters hand back the
 * same string and objects while their inputs stay put costs a pointer compare per field.
 */
export function toolKeyForPrefix(tool: AgentTool): ToolKey {
	return [
		tool.name ?? "",
		tool.description ?? "",
		String(tool.strict ?? ""),
		String(tool.deferLoading ?? ""),
		tool.customWireName ?? "",
		tool.intent ?? "require",
		toolWireSchema(tool),
		objectOrUndefined(tool.customFormat),
		objectOrUndefined(tool.examples),
		objectOrUndefined(tool.native),
	];
}

/** Whether `recorded` holds the same per-tool keys as `keys` ({@link toolKeyForPrefix}), in order, field by field. */
export function sameToolKeys(recorded: readonly ToolKey[] | undefined, keys: readonly ToolKey[]): boolean {
	if (recorded === undefined || recorded.length !== keys.length) return false;
	for (let i = 0; i < keys.length; i++) {
		const before = recorded[i];
		const now = keys[i];
		for (let field = 0; field < now.length; field++) {
			if (before[field] !== now[field]) return false;
		}
	}
	return true;
}

/** `value` when it is an object or function, compared by reference; undefined for a primitive, `null` included. */
function objectOrUndefined(value: unknown): object | undefined {
	return (typeof value === "object" || typeof value === "function") && value !== null ? value : undefined;
}
