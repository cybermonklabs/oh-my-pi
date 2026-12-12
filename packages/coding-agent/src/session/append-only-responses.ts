import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context, Model, Tool } from "@oh-my-pi/pi-ai";
import type {
	OpenAIResponsesPrefix,
	OpenAIResponsesPrefixStore,
} from "@oh-my-pi/pi-ai/providers/openai-responses-prefix";
import { isRecord, isStringList, structuredCloneJSON } from "@oh-my-pi/pi-utils";
import { declaredTools } from "../utils/tool-declarations";
import type { AppendOnlySystemPrompt } from "./append-only-system-prompt";
import { ADDITIONAL_TOOLS_MESSAGE_TYPE, type AdditionalToolsDetails, type CustomMessage } from "./messages";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { promptCacheModelKey } from "./settings-stream-fn";

const PREFIX_RECORD_TYPE = "openai-responses-prefix";

interface PrefixRecord extends OpenAIResponsesPrefix {
	modelKey: string;
	epoch: string;
	removed: string[];
}

function isPrefixRecord(value: unknown): value is PrefixRecord {
	return (
		isRecord(value) &&
		typeof value.modelKey === "string" &&
		typeof value.epoch === "string" &&
		isStringList(value.toolNames) &&
		isStringList(value.removed) &&
		(value.tools === undefined || Array.isArray(value.tools)) &&
		(value.effort === undefined || (isRecord(value.effort) && Array.isArray(value.effort.transitions)))
	);
}

function additionalTools(message: AgentMessage, modelKey: string, epoch: string): Tool[] | undefined {
	if (message.role !== "custom" || message.customType !== ADDITIONAL_TOOLS_MESSAGE_TYPE) return undefined;
	const details = message.details;
	return isRecord(details) && details.modelKey === modelKey && details.epoch === epoch && Array.isArray(details.tools)
		? (details.tools as Tool[])
		: undefined;
}

/** Restores only the active branch's records for the current model and compaction epoch. */
export class AppendOnlyResponses {
	#branch: readonly SessionEntry[] | undefined;
	#scanned = 0;
	#epoch = "";
	#records = new Map<string, PrefixRecord>();

	constructor(
		private readonly session: SessionManager,
		private readonly prompt: AppendOnlySystemPrompt,
		private readonly normalize: (model: Model, tools: AgentTool[]) => Tool[],
	) {}

	#recordsOf(epoch: string): ReadonlyMap<string, PrefixRecord> {
		const branch = this.session.isHistoryLoaded() ? this.session.getBranchView() : this.session.getBranchFromCut();
		if (this.#branch !== branch || this.#epoch !== epoch) {
			this.#branch = branch;
			this.#epoch = epoch;
			this.#scanned = 0;
			this.#records.clear();
		}
		for (; this.#scanned < branch.length; this.#scanned++) {
			const entry = branch[this.#scanned];
			if (
				entry.type === "custom" &&
				entry.customType === PREFIX_RECORD_TYPE &&
				isPrefixRecord(entry.data) &&
				entry.data.epoch === epoch
			) {
				this.#records.set(entry.data.modelKey, entry.data);
			}
		}
		return this.#records;
	}

	#recordFor(modelKey: string, epoch: string): PrefixRecord | undefined {
		return this.#recordsOf(epoch).get(modelKey);
	}

	/**
	 * Whether the current compaction epoch keeps a prefix or an append-only system prompt for any model: its stored
	 * tool results must not change.
	 */
	retainsPrefix(): boolean {
		return this.#recordsOf(this.prompt.epoch).size > 0 || this.prompt.keepsPrompt();
	}

	store(model: Model, context: Context): OpenAIResponsesPrefixStore {
		const modelKey = promptCacheModelKey(model, undefined);
		const epoch = this.prompt.epoch;
		const sessionId = this.session.getSessionId();
		const current = () => this.session.getSessionId() === sessionId && this.prompt.epoch === epoch;
		let previous = this.#recordFor(modelKey, epoch);
		return {
			get previous() {
				return previous;
			},
			keepsSystemPrompt: this.prompt.leading(model) !== undefined,
			recordSystemPrompt: (sent, built) => {
				if (current()) this.prompt.record(model, sent, built);
			},
			record: prefix => {
				if (!current()) return;
				const active = new Set(context.tools?.map(tool => tool.name));
				const declared = new Set(prefix.toolNames);
				for (const message of context.messages) {
					if (message.role === "developer") {
						for (const tool of message.additionalTools ?? []) declared.add(tool.name);
					}
				}
				const removed = [...declared].filter(name => !active.has(name));
				const next = { ...prefix, modelKey, epoch, removed };
				if (Bun.deepEquals(previous, next)) return;
				this.session.appendCustomEntry(PREFIX_RECORD_TYPE, next);
				previous = next;
			},
		};
	}

	addition(
		model: Model,
		tools: AgentTool[],
		messages: readonly AgentMessage[],
	): CustomMessage<AdditionalToolsDetails> | undefined {
		const modelKey = promptCacheModelKey(model, undefined);
		const epoch = this.prompt.epoch;
		const previous = this.#recordFor(modelKey, epoch);
		if (!previous) return undefined;
		const declared = new Set(previous.toolNames);
		for (const message of messages) {
			for (const tool of additionalTools(message, modelKey, epoch) ?? []) declared.add(tool.name);
		}
		const candidates = tools.filter(tool => !declared.has(tool.name));
		if (candidates.length === 0) return undefined;
		const added = declaredTools(this.normalize(model, candidates));
		if (!added?.length) return undefined;
		return {
			role: "custom",
			customType: ADDITIONAL_TOOLS_MESSAGE_TYPE,
			content: "",
			details: { modelKey, epoch, tools: structuredCloneJSON(added) },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/** Refuse withdrawn names before trying the device and MCP fallback routes. */
	refusal(model: Model, name: string): string | undefined {
		const record = this.#recordFor(promptCacheModelKey(model, undefined), this.prompt.epoch);
		if (!record) return undefined;
		const alias = record.tools?.findIndex(tool => tool.type === "custom" && tool.name === name) ?? -1;
		const internalName = record.toolNames[alias] ?? name;
		return record.removed.includes(internalName) ? `Tool ${name} is not available.` : undefined;
	}

	filter(messages: AgentMessage[], model: Model): AgentMessage[] {
		const modelKey = promptCacheModelKey(model, undefined);
		const epoch = this.prompt.epoch;
		const keep = (message: AgentMessage) =>
			message.role !== "custom" ||
			message.customType !== ADDITIONAL_TOOLS_MESSAGE_TYPE ||
			additionalTools(message, modelKey, epoch) !== undefined;
		return messages.every(keep) ? messages : messages.filter(keep);
	}
}
