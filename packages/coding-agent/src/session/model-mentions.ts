import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import modelMentionDescription from "../prompts/agents/model-mention.md" with { type: "text" };
import { getBundledAgent } from "../task/agents";
import type { AgentDefinition } from "../task/types";
import {
	MODEL_MENTION_RE,
	type ModelMention,
	modelMentionDisplayName,
	modelMentionName,
	modelMentionTag,
} from "@oh-my-pi/pi-tui/prompt/model-mention-syntax";
import { AUTO_THINKING, parseEffort } from "@oh-my-pi/pi-tui/thinking";
import type { SessionEntry } from "./session-entries";
import type { SessionJournalView } from "./session-manager";
import type { SessionReducer } from "./session-reducers";

/** Journal entry identifying a model the user authorized for delegation. */
export const MODEL_MENTION_ENTRY_TYPE = "model_mention";

/** Replay valid branch entries, keeping the first occurrence of each agent and selector. */
export function readModelMentions(entries: readonly SessionEntry[]): ModelMention[] {
	const mentions: ModelMention[] = [];
	const agents = new Set<string>();
	const selectors = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== MODEL_MENTION_ENTRY_TYPE || !isRecord(entry.data)) continue;
		const { agent, selector, name, thinkingLevel } = entry.data;
		if (
			typeof agent !== "string" ||
			!/^m\d+$/.test(agent) ||
			typeof selector !== "string" ||
			typeof name !== "string" ||
			(thinkingLevel !== undefined &&
				(typeof thinkingLevel !== "string" ||
					parseEffort(thinkingLevel) !== thinkingLevel ||
					!selector.endsWith(`:${thinkingLevel}`)))
		)
			continue;
		if (agents.has(agent) || selectors.has(selector)) continue;
		agents.add(agent);
		selectors.add(selector);
		mentions.push({ agent, selector, name, thinkingLevel });
	}
	return mentions;
}

/** State of {@link modelMentionsReducer}: the mention entries {@link readModelMentions} keeps, in order. */
export interface ModelMentionsState {
	kept: SessionEntry[];
}

/** {@link readModelMentions} as a fold over the branch: the first valid mention of each agent and selector. */
export const modelMentionsReducer: SessionReducer<ModelMentionsState, ModelMention[]> = {
	id: "core.model-mentions",
	version: 1,
	scope: "path",
	retains: "the first valid mention entry of each agent and selector",
	init: () => ({ kept: [] }),
	step(state, entry) {
		if (entry.type !== "custom" || entry.customType !== MODEL_MENTION_ENTRY_TYPE) return;
		if (readModelMentions([...state.kept, entry]).length > state.kept.length) state.kept.push(entry);
	},
	read: state => readModelMentions(state.kept),
	validate: (state): state is ModelMentionsState => isRecord(state) && Array.isArray(state.kept),
};

/** A `^` selector resolved within the session picker's model scope. */
export type ResolvedModelMention = Omit<ModelMention, "agent">;

/** Session capabilities needed to authorize and persist model mentions. */
export interface ModelMentionHost {
	sessionManager: SessionJournalView;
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
		this.#mentions = this.#host.sessionManager.readReducer(modelMentionsReducer);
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
	 * Resolve `provider/id[:level]` within the session picker's model scope. Exact ids win:
	 * some contain colons (`qwen3:8b`) or end in a level name (`glm-4.7:max`). A level
	 * spelling whose canonical selector is another model's id (`:ma` beside a literal
	 * `…:max`) stays unresolved, since dispatch would run that other model.
	 */
	resolve(selector: string): ResolvedModelMention | undefined {
		const scoped = this.#host.scopedModels();
		const models = scoped.length > 0 ? scoped : this.#host.modelRegistry.getAvailable();
		const exact = models.find(model => formatModelString(model) === selector);
		if (exact) return { selector, name: modelMentionDisplayName(exact) };
		const colon = selector.lastIndexOf(":");
		if (colon <= 0) return undefined;
		const base = selector.slice(0, colon);
		const model = models.find(candidate => formatModelString(candidate) === base);
		if (!model) return undefined;
		const suffix = selector.slice(colon + 1);
		if (suffix === AUTO_THINKING) return { selector: base, name: modelMentionDisplayName(model) };
		const effort = parseEffort(suffix);
		if (effort === undefined || !getSupportedEfforts(model).includes(effort)) return undefined;
		const canonical = `${base}:${effort}`;
		const isModelId = (candidate: Model) => formatModelString(candidate) === canonical;
		if (models.some(isModelId) || (scoped.length > 0 && this.#host.modelRegistry.getAvailable().some(isModelId))) {
			return undefined;
		}
		return {
			selector: canonical,
			name: modelMentionName(modelMentionDisplayName(model), effort),
			thinkingLevel: effort,
		};
	}

	/** Replace model selectors, optionally staging new authorizations for one input. */
	expandMentions(text: string, stage?: (mention: ModelMention) => void): string {
		if (!text.includes("^")) return text;
		return text.replace(MODEL_MENTION_RE, (token, delimiter: string, selector: string) => {
			let mention = this.#bySelector.get(selector);
			if (!mention) {
				const resolved = this.resolve(selector);
				if (!resolved) return token;
				mention = this.#bySelector.get(resolved.selector);
				if (!mention) {
					mention = this.#reserve(resolved);
					if (stage) stage(mention);
					else this.#authorize(mention);
				}
			}
			return `${delimiter}${modelMentionTag(mention)}`;
		});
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
				}),
				model: [mention.selector],
				thinkingLevel: mention.thinkingLevel ?? task.thinkingLevel,
				filePath: undefined,
			});
		}
		return agents;
	}
}
