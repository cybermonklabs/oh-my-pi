import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context, Model, Tool } from "@oh-my-pi/pi-ai";
import type {
	OpenAIResponsesPrefix,
	OpenAIResponsesPrefixStore,
} from "@oh-my-pi/pi-ai/providers/openai-responses-prefix";
import { normalizeSystemPrompts } from "@oh-my-pi/pi-ai/utils";
import { isRecord, isStringList, structuredCloneJSON } from "@oh-my-pi/pi-utils";
import type { ReadonlyValue } from "@oh-my-pi/pi-utils/readonly-value";
import { declaredTools } from "../utils/tool-declarations";
import { type AppendOnlySystemPrompt, systemPromptDigest } from "./append-only-system-prompt";
import { guardsSessionEntries, snapshotEntryValue } from "./entry-ownership";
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

function isPrefixRecord(value: unknown): value is ReadonlyValue<PrefixRecord> {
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

/**
 * Restores only the active branch's records for the current model and compaction epoch. Holds the view weakly and
 * each record by position, as {@link AppendOnlySystemPrompt}'s scans do. Prefix records stay whole by kind.
 */
export class AppendOnlyResponses {
	/** The branch view `#records` indexes, held weakly. */
	#branch: WeakRef<readonly SessionEntry[]> | undefined;
	#scanned = 0;
	#epoch = "";
	/** The epoch's latest record of each model: its position in the view, by model key. */
	#records = new Map<string, number>();

	constructor(
		private readonly session: SessionManager,
		private readonly prompt: AppendOnlySystemPrompt,
		private readonly normalize: (model: Model, tools: AgentTool[]) => Tool[],
	) {}

	/** Updates the positions in `#records` for this epoch and returns the current view they index. */
	#scanRecords(epoch: string): readonly SessionEntry[] {
		const branch = this.session.isHistoryLoaded() ? this.session.getBranchView() : this.session.getBranchFromCut();
		if (this.#branch?.deref() !== branch || this.#epoch !== epoch) {
			this.#branch = new WeakRef(branch);
			this.#epoch = epoch;
			this.#scanned = 0;
			this.#records.clear();
		}
		for (; this.#scanned < branch.length; this.#scanned++) {
			const entry = branch[this.#scanned];
			if (entry.type !== "custom" || entry.customType !== PREFIX_RECORD_TYPE) continue;
			const data = entry.data;
			if (isPrefixRecord(data) && data.epoch === epoch) this.#records.set(data.modelKey, this.#scanned);
		}
		return branch;
	}

	/** `epoch`'s latest record for `modelKey`: the entry at its position, its `data` read once. */
	#recordFor(modelKey: string, epoch: string): ReadonlyValue<PrefixRecord> | undefined {
		const branch = this.#scanRecords(epoch);
		const position = this.#records.get(modelKey);
		if (position === undefined) return undefined;
		const replacement = this.prompt.replacement(modelKey);
		if (replacement && position < replacement.position) return undefined;
		const entry = branch[position];
		if (entry.type !== "custom") return undefined;
		const data = entry.data;
		return isPrefixRecord(data) ? data : undefined;
	}

	/**
	 * Whether the current compaction epoch keeps a prefix or an append-only system prompt for any model: its stored
	 * tool results must not change.
	 */
	retainsPrefix(): boolean {
		this.#scanRecords(this.prompt.epoch);
		return this.#records.size > 0 || this.prompt.keepsPrompt();
	}

	store(model: Model, context: Context, replaceSystemPromptPrefix = false): OpenAIResponsesPrefixStore {
		const modelKey = promptCacheModelKey(model, undefined);
		const epoch = this.prompt.epoch;
		const sessionId = this.session.getSessionId();
		const current = () => this.session.getSessionId() === sessionId && this.prompt.epoch === epoch;
		const replacing = replaceSystemPromptPrefix;
		const saved = this.prompt.reasoningBoundary(model);
		const reasoningCutoff = replacing
			? context.messages.reduce((last, message) => Math.max(last, message.timestamp), saved?.through ?? 0)
			: this.prompt.replacement(modelKey)?.through;
		const epochId = replacing ? crypto.randomUUID() : saved?.epoch;
		const reasoningEpoch =
			epochId === undefined
				? undefined
				: `${epochId}:${modelKey}:${systemPromptDigest(normalizeSystemPrompts(context.systemPrompt))}`;
		let previous = replacing ? undefined : this.#recordFor(modelKey, epoch);
		return {
			get previous() {
				return previous;
			},
			keepsSystemPrompt: replacing || this.prompt.leading(model) !== undefined,
			startsFreshChain: replacing,
			reasoningCutoff,
			reasoningEpoch,
			recordSystemPrompt: (sent, built) => {
				if (current()) {
					this.prompt.record(
						model,
						sent,
						built,
						replacing && epochId && reasoningCutoff !== undefined
							? { through: reasoningCutoff, epoch: epochId }
							: undefined,
					);
				}
			},
			record: prefix => {
				if (!current()) return;
				const active = new Set(context.tools?.map(tool => tool.name));
				const declared = new Set(prefix.toolNames);
				for (const message of context.messages) {
					if (reasoningCutoff !== undefined && message.timestamp <= reasoningCutoff) continue;
					if (message.role === "developer") {
						for (const tool of message.additionalTools ?? []) declared.add(tool.name);
					}
				}
				const removed = [...declared].filter(name => !active.has(name));
				const next = { ...prefix, modelKey, epoch, removed };
				const unchanged = guardsSessionEntries
					? Bun.deepEquals(snapshotEntryValue(previous), snapshotEntryValue(next))
					: Bun.deepEquals(previous, next);
				if (unchanged) return;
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
		const cutoff = this.prompt.replacement(modelKey)?.through;
		for (const message of messages) {
			if (cutoff !== undefined && message.timestamp <= cutoff) continue;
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
