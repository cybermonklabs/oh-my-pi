import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import modelMentionDescription from "../prompts/agents/model-mention.md" with { type: "text" };
import { MODEL_SPEED_TIERS, parseModelSpeed, supportedModelSpeeds } from "../config/service-tier";
import { getBundledAgent } from "../task/agents";
import type { AgentDefinition } from "../task/types";
import { parseEffort } from "../thinking/levels";
import {
	MODEL_MENTION_TAG_RE,
	mentionDispatchSelector,
	type ModelMention,
	type ModelMentionModifier,
	type ModelMentionModifiers,
	modelMentionDisplayName,
	modelMentionName,
	parseModelMentionModifier,
	withMentionModifiers,
} from "./model-mention-syntax";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

/** Journal entry identifying a model the user authorized for delegation. */
export const MODEL_MENTION_ENTRY_TYPE = "model_mention";

/** The `m<N>` agents whose expanded mention tags appear in `text`. */
export function referencedModelAgents(text: string): Set<string> {
	return new Set(Array.from(text.matchAll(MODEL_MENTION_TAG_RE), match => match[1]!));
}

/** Replay valid branch entries, keeping the first occurrence of each agent and selector. */
export function readModelMentions(entries: readonly SessionEntry[]): ModelMention[] {
	const mentions: ModelMention[] = [];
	const agents = new Set<string>();
	const selectors = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== MODEL_MENTION_ENTRY_TYPE || !isRecord(entry.data)) continue;
		const { agent, selector, name, thinkingLevel, speed } = entry.data;
		// Modifiers must be canonical spellings that the selector ends with.
		const effort = typeof thinkingLevel === "string" ? parseEffort(thinkingLevel) : undefined;
		const tier = typeof speed === "string" ? parseModelSpeed(speed) : undefined;
		if (
			typeof agent !== "string" ||
			!/^m\d+$/.test(agent) ||
			typeof selector !== "string" ||
			typeof name !== "string" ||
			effort !== thinkingLevel ||
			tier !== speed ||
			!selector.endsWith(withMentionModifiers("", { effort, speed: tier }))
		)
			continue;
		if (agents.has(agent) || selectors.has(selector)) continue;
		agents.add(agent);
		selectors.add(selector);
		mentions.push({ agent, selector, name, thinkingLevel: effort, speed: tier });
	}
	return mentions;
}

/** The mention records of one branch view, as far as it was read. */
interface ModelMentionScan {
	/** {@link SessionManager.editRevision} at the scan: an entry edited in place since is read again. */
	readonly editRevision: number;
	scanned: number;
	readonly records: SessionEntry[];
}

const modelMentionScans = new WeakMap<readonly SessionEntry[], ModelMentionScan>();

/**
 * {@link readModelMentions} of `session`'s branch, as a new list. Every prune asks, so a later call reads only the
 * mention records and the entries added since.
 */
export function branchModelMentions(session: Pick<SessionManager, "getBranchView" | "editRevision">): ModelMention[] {
	const branch = session.getBranchView();
	const { editRevision } = session;
	let scan = modelMentionScans.get(branch);
	if (!scan || scan.editRevision !== editRevision) {
		scan = { editRevision, scanned: 0, records: [] };
		modelMentionScans.set(branch, scan);
	}
	for (; scan.scanned < branch.length; scan.scanned++) {
		const entry = branch[scan.scanned]!;
		if (entry.type === "custom" && entry.customType === MODEL_MENTION_ENTRY_TYPE) scan.records.push(entry);
	}
	return readModelMentions(scan.records);
}

/** A `^` selector resolved within the session picker's model scope. */
export type ResolvedModelMention = Omit<ModelMention, "agent">;

/** Session capabilities needed to authorize and persist model mentions. */
export interface ModelMentionHost {
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
	scopedModels(): ReadonlyArray<Model>;
	/** User-authorized model agents inherited from the parent session. */
	inheritedAgents?: readonly AgentDefinition[];
}

/** Owns branch-local pseudonyms for models explicitly tagged by the user. */
export class ModelMentionRegistry {
	readonly #host: ModelMentionHost;
	readonly #inheritedAgents: readonly AgentDefinition[];
	#mentions: ModelMention[] = [];
	readonly #bySelector = new Map<string, ModelMention>();
	readonly #agents = new Set<string>();
	// Owners share the same alias for a selector until one publishes it or the last drops it.
	readonly #reserved = new Map<string, { mention: ModelMention; owners: number }>();
	readonly #reservedAgentNames = new Set<string>();

	constructor(host: ModelMentionHost) {
		this.#host = host;
		this.#inheritedAgents = host.inheritedAgents ?? [];
	}

	/** Rebuild pseudonyms after resume, rewind, or a session switch. */
	syncFromBranch(): void {
		this.#mentions = branchModelMentions(this.#host.sessionManager);
		this.#bySelector.clear();
		this.#agents.clear();
		for (const agent of this.#inheritedAgents) {
			this.#agents.add(agent.name);
		}
		for (const mention of this.#mentions) {
			this.#bySelector.set(mention.selector, mention);
			this.#agents.add(mention.agent);
		}
	}

	/** User-authorized model pseudonyms in first-mention order. */
	get mentions(): readonly ModelMention[] {
		return this.#mentions;
	}

	/**
	 * Resolve `provider/id[:level][:speed]` (modifiers in either order) within the session picker's
	 * model scope. Exact ids win: some contain colons (`qwen3:8b`) or end in a level name
	 * (`glm-4.7:max`). Levels and speeds the model cannot run stay unresolved.
	 */
	resolve(selector: string): ResolvedModelMention | undefined {
		const scoped = this.#host.scopedModels();
		const models = scoped.length > 0 ? scoped : this.#host.modelRegistry.getAvailable();
		const named = (id: string) => models.find(model => formatModelString(model) === id);
		const exact = named(selector);
		if (exact) return { selector, name: modelMentionDisplayName(exact) };
		// Peel at most one effort and one speed segment, in either order, until the rest names a model.
		const modifiers: ModelMentionModifiers = {};
		let base = selector;
		let peeled: ModelMentionModifier["kind"] | undefined;
		for (let round = 0; round < 2; round++) {
			const colon = base.lastIndexOf(":");
			if (colon <= 0) return undefined;
			const modifier = parseModelMentionModifier(base.slice(colon + 1));
			if (!modifier || modifier.kind === peeled) return undefined;
			peeled = modifier.kind;
			if (modifier.kind === "effort") modifiers.effort = modifier.effort;
			else modifiers.speed = modifier.speed;
			base = base.slice(0, colon);
			const model = named(base);
			if (!model) continue;
			const { effort, speed } = modifiers;
			if (effort && !getSupportedEfforts(model).includes(effort)) return undefined;
			if (speed && !supportedModelSpeeds(model).includes(speed)) return undefined;
			// A spelling whose canonical or dispatched selector is another model's id (`:ma` beside a
			// literal `…:max`) stays unresolved: the tag would name or run that other model.
			const canonical = withMentionModifiers(base, modifiers);
			const dispatch = withMentionModifiers(base, { effort });
			const isOtherModel = (id: string) =>
				id !== base &&
				(models.some(candidate => formatModelString(candidate) === id) ||
					(scoped.length > 0 &&
						this.#host.modelRegistry.getAvailable().some(candidate => formatModelString(candidate) === id)));
			if (isOtherModel(canonical) || isOtherModel(dispatch)) return undefined;
			return {
				selector: canonical,
				name: modelMentionName(modelMentionDisplayName(model), modifiers),
				...(effort ? { thinkingLevel: effort } : {}),
				...(speed ? { speed } : {}),
			};
		}
		return undefined;
	}

	/** Reserve a user reference for its input, or authorize it immediately for an ordinary submission. */
	register(selector: string, stage?: (mention: ModelMention) => void): ModelMention | undefined {
		const existing = this.#bySelector.get(selector);
		if (existing) return existing;
		const resolved = this.resolve(selector);
		if (!resolved) return undefined;
		const authorized = this.#bySelector.get(resolved.selector);
		if (authorized) return authorized;
		const mention = this.#reserve(resolved);
		if (stage) stage(mention);
		else this.#authorize(mention);
		return mention;
	}

	#reserve(resolved: ResolvedModelMention): ModelMention {
		const existing = this.#reserved.get(resolved.selector)?.mention;
		if (existing && !this.#agents.has(existing.agent)) return existing;
		let next = 1;
		while (this.#agents.has(`m${next}`) || this.#reservedAgentNames.has(`m${next}`)) next++;
		return { agent: `m${next}`, ...resolved };
	}

	retain(mention: ModelMention): void {
		const reservation = this.#reserved.get(mention.selector);
		if (reservation?.mention === mention) reservation.owners++;
		else {
			if (reservation) this.#reservedAgentNames.delete(reservation.mention.agent);
			this.#reserved.set(mention.selector, { mention, owners: 1 });
			this.#reservedAgentNames.add(mention.agent);
		}
	}

	release(mentions: Iterable<ModelMention>): void {
		for (const mention of mentions) {
			const reservation = this.#reserved.get(mention.selector);
			if (reservation?.mention === mention && --reservation.owners === 0) this.#releaseReservation(mention.selector);
		}
	}

	#releaseReservation(selector: string): void {
		const reservation = this.#reserved.get(selector);
		if (!reservation) return;
		this.#reserved.delete(selector);
		this.#reservedAgentNames.delete(reservation.mention.agent);
	}

	isAuthorized(mention: ModelMention): boolean {
		return this.#bySelector.get(mention.selector)?.agent === mention.agent;
	}

	/** Publish only the authorizations owned by an input that reached delivery. */
	authorize(mentions: Iterable<ModelMention>): void {
		for (const mention of mentions) this.#authorize(mention);
	}

	#authorize(mention: ModelMention): void {
		if (this.#bySelector.has(mention.selector) || this.#agents.has(mention.agent)) return;
		this.#host.sessionManager.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, mention);
		this.#mentions.push(mention);
		this.#bySelector.set(mention.selector, mention);
		this.#agents.add(mention.agent);
		this.#releaseReservation(mention.selector);
	}

	/** Live agents by default, or just the new agents previewed for one input. */
	sessionAgents(pending?: Iterable<ModelMention>): AgentDefinition[] {
		const task = getBundledAgent("task");
		if (!task) throw new Error("Bundled task agent is unavailable");
		const agents: AgentDefinition[] = pending ? [] : [...this.#inheritedAgents];
		const inheritedNames = !pending && agents.length > 0 ? new Set(agents.map(agent => agent.name)) : undefined;
		for (const mention of pending ?? this.#mentions) {
			if (
				pending
					? this.#bySelector.has(mention.selector) || this.#agents.has(mention.agent)
					: inheritedNames?.has(mention.agent)
			) {
				continue;
			}
			agents.push({
				...task,
				name: mention.agent,
				description: prompt.render(modelMentionDescription, {
					name: mention.name,
					selector: mention.selector,
					effort: mention.thinkingLevel,
					speed: mention.speed,
				}),
				model: [mentionDispatchSelector(mention)],
				thinkingLevel: mention.thinkingLevel ?? task.thinkingLevel,
				serviceTier: mention.speed && MODEL_SPEED_TIERS[mention.speed],
				filePath: undefined,
			});
		}
		return agents;
	}
}
