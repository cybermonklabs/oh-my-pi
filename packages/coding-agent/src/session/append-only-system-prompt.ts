import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { isRecord, isStringList, prompt } from "@oh-my-pi/pi-utils";
import promptChangeTemplate from "../prompts/system/system-prompt-change.md" with { type: "text" };
import { MARKER_PREFIX } from "../secrets/session-store-matcher";
import { type CustomMessage, SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE } from "./messages";
import {
	diffPromptSections,
	isPromptSectionKind,
	type PromptSectionChange,
	promptSectionKey,
	promptSections,
} from "./prompt-sections";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { promptCacheModelKey } from "./settings-stream-fn";

export const SYSTEM_PROMPT_CUSTOM_TYPE = "system-prompt";
export const SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE = "system-prompt-digest";

/** Equal digests mean equal prompt blocks. */
export function systemPromptDigest(blocks: readonly string[]): string {
	let hash = BigInt(blocks.length);
	for (const block of blocks) hash = Bun.hash.wyhash(block, hash);
	return hash.toString(16);
}

interface PromptChangeDetails {
	modelKey: string;
	epoch: string;
	changes: PromptSectionChange[];
}

function promptChangeDetails(message: AgentMessage): PromptChangeDetails | undefined {
	if (message.role !== "custom" || message.customType !== SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE) return undefined;
	const details = message.details;
	if (
		!isRecord(details) ||
		typeof details.modelKey !== "string" ||
		typeof details.epoch !== "string" ||
		!Array.isArray(details.changes)
	)
		return undefined;
	return { modelKey: details.modelKey, epoch: details.epoch, changes: details.changes.filter(isSectionChange) };
}

function isSectionChange(value: unknown): value is PromptSectionChange {
	return (
		isRecord(value) &&
		isPromptSectionKind(value.kind) &&
		typeof value.name === "string" &&
		typeof value.ordinal === "number" &&
		(value.change === "removed" ||
			((value.change === "added" || value.change === "changed") && typeof value.text === "string"))
	);
}

/** Whether `entry` starts an epoch: a compaction or a reset (`/clear`), past which no older prompt record is read. */
function startsEpoch(entry: SessionEntry): boolean {
	return entry.type === "compaction" || entry.type === "reset_boundary";
}

interface PromptRecord {
	modelKey: unknown;
	digest: string;
	blocks: string[];
	built: unknown;
}

/** The fields of a `system-prompt` record whose blocks hash to its digest, or whose blocks are masked. */
function promptRecord(entry: SessionEntry): PromptRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_CUSTOM_TYPE || !isRecord(entry.data)) {
		return undefined;
	}
	const { modelKey, blocks, digest, built } = entry.data;
	if (typeof digest !== "string" || !isStringList(blocks)) return undefined;
	// A masked record no longer hashes to the live prompt's digest. Replay its stored blocks.
	if (systemPromptDigest(blocks) !== digest && !blocks.some(block => block.includes(MARKER_PREFIX))) return undefined;
	return { modelKey, digest, blocks, built };
}

interface BranchScan {
	branch: readonly SessionEntry[];
	scanned: number;
	epoch: string;
	leading: Map<string, string[]>;
	/** The same items before any payload hook, where the hook changed them: what prompt changes compare with. */
	built: Map<string, string[]>;
	legacy: Map<string, string[]>;
	legacyDigest?: string;
}

/** The branch's current epoch, and whether it holds an append-only record, read without any record's blocks. */
interface EpochScan {
	branch: readonly SessionEntry[];
	scanned: number;
	epoch: string;
	/** An append-only record (one that names its model) is in the epoch. */
	keyed: boolean;
}

/** The leading items and section changes of each model since the branch's last compaction or reset. */
export class AppendOnlySystemPrompt {
	#scan: BranchScan | undefined;
	#epochScan: EpochScan | undefined;

	constructor(private readonly session: SessionManager) {}

	/** Drops the branch view and its prompt blocks on terminal session disposal. */
	clear(): void {
		this.#scan = undefined;
		this.#epochScan = undefined;
	}

	/**
	 * The epoch and its append-only records, scanned from the same start as {@link #readBranch} but keeping no block:
	 * a session on any model asks before each prune ({@link keepsPrompt}), and the blocks of a stored prompt leave
	 * memory once a compaction moves its record before the cut.
	 */
	#readEpoch(): EpochScan {
		const branch = this.session.isHistoryLoaded() ? this.session.getBranchView() : this.session.getBranchFromCut();
		let scan = this.#epochScan;
		if (scan?.branch !== branch) {
			scan = { branch, scanned: Math.max(branch.findLastIndex(startsEpoch), 0), epoch: "", keyed: false };
			this.#epochScan = scan;
		}
		for (; scan.scanned < branch.length; scan.scanned++) {
			const entry = branch[scan.scanned];
			if (startsEpoch(entry)) {
				scan.epoch = entry.id;
				scan.keyed = false;
			} else if (!scan.keyed) {
				scan.keyed = typeof promptRecord(entry)?.modelKey === "string";
			}
		}
		if (this.#scan && (this.#scan.branch !== branch || this.#scan.epoch !== scan.epoch)) {
			// Release obsolete prompt blocks even when only epoch checks run on another model.
			this.#scan = undefined;
		}
		return scan;
	}

	#readBranch(): BranchScan {
		const branch = this.session.isHistoryLoaded() ? this.session.getBranchView() : this.session.getBranchFromCut();
		let scan = this.#scan;
		if (scan?.branch !== branch) {
			// From the last compaction or reset, which drops all the loop below read before it: no older record is
			// read, so their bodies stay in the store.
			const start = branch.findLastIndex(startsEpoch);
			scan = {
				branch,
				scanned: Math.max(start, 0),
				epoch: "",
				leading: new Map(),
				built: new Map(),
				legacy: new Map(),
			};
			this.#scan = scan;
		}
		for (; scan.scanned < branch.length; scan.scanned++) {
			const entry = branch[scan.scanned];
			if (startsEpoch(entry)) {
				scan.epoch = entry.id;
				scan.leading.clear();
				scan.built.clear();
				scan.legacy.clear();
				scan.legacyDigest = undefined;
			} else if (entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE) {
				const record = promptRecord(entry);
				if (!record) continue;
				if (typeof record.modelKey === "string") {
					scan.leading.set(record.modelKey, record.blocks);
					if (isStringList(record.built)) scan.built.set(record.modelKey, record.built);
				} else {
					scan.legacy.set(record.digest, record.blocks);
				}
			} else if (entry.type === "custom" && entry.customType === SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE) {
				scan.legacyDigest = typeof entry.data === "string" ? entry.data : undefined;
			} else if (
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.promptCacheModelKey &&
				scan.legacyDigest
			) {
				const stored = scan.legacy.get(scan.legacyDigest);
				if (stored && !scan.leading.has(entry.message.promptCacheModelKey)) {
					scan.leading.set(entry.message.promptCacheModelKey, stored);
				}
			}
		}
		return scan;
	}

	get epoch(): string {
		return this.#readEpoch().epoch;
	}

	leading(model: Model): string[] | undefined {
		return this.#readBranch().leading.get(promptCacheModelKey(model, undefined));
	}

	/** Whether the current epoch holds an append-only record of any model's leading items. */
	keepsPrompt(): boolean {
		return this.#readEpoch().keyed;
	}

	/**
	 * Record the leading developer items a main request sent, once the provider accepted it, with `built`, the same
	 * items before any payload hook, when the hook changed them.
	 */
	record(model: Model, blocks: string[], built: string[]): void {
		const modelKey = promptCacheModelKey(model, undefined);
		if (this.#readBranch().leading.has(modelKey)) return;
		const unchanged = built.length === blocks.length && built.every((block, index) => block === blocks[index]);
		this.session.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, {
			modelKey,
			digest: systemPromptDigest(blocks),
			blocks,
			...(unchanged ? {} : { built }),
		});
	}

	change(
		model: Model,
		built: readonly string[],
		messages: readonly AgentMessage[],
	): CustomMessage<PromptChangeDetails> | undefined {
		const { epoch, leading, built: builds } = this.#readBranch();
		const modelKey = promptCacheModelKey(model, undefined);
		// A hook's edit stays out of the comparison: the live build has never had it.
		const base = builds.get(modelKey) ?? leading.get(modelKey);
		if (!base) return undefined;
		const mask = this.session.storeMask();
		const masked = (text: string) => mask?.maskText(text) ?? text;
		const told = new Map(
			promptSections(base.map(masked), { includeFrame: true }).map(section => [promptSectionKey(section), section]),
		);
		for (const message of messages) {
			const details = promptChangeDetails(message);
			if (details?.modelKey !== modelKey || details.epoch !== epoch) continue;
			for (const section of details.changes) {
				const name = masked(section.name);
				const key = promptSectionKey({ ...section, name });
				if (section.change === "removed") told.delete(key);
				else if (section.text !== undefined) told.set(key, { ...section, name, text: masked(section.text) });
			}
		}
		const maskedLive = promptSections(built.map(masked), { includeFrame: true });
		const changes = diffPromptSections(told.values(), maskedLive);
		if (changes.length === 0) return undefined;
		// Compare in store form, but send the live text of a genuinely changed section.
		if (mask) {
			const liveByKey = new Map(
				promptSections(built, { includeFrame: true }).map(section => [
					promptSectionKey({ ...section, name: masked(section.name) }),
					section,
				]),
			);
			for (const change of changes) {
				const section = liveByKey.get(promptSectionKey(change));
				if (section && change.text === masked(section.text)) Object.assign(change, section);
			}
		}
		return {
			role: "custom",
			customType: SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE,
			content: prompt.render(promptChangeTemplate, {
				changes: changes.map(change => ({
					name: change.name || "Unheaded text",
					occurrence: change.ordinal > 1 ? change.ordinal : undefined,
					removed: change.change === "removed",
					text: change.text,
				})),
			}),
			details: { modelKey, epoch, changes },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/** Changes from a different model or from before the latest compaction do not apply to this request. */
	filter(messages: AgentMessage[], model: Model): AgentMessage[] {
		const { epoch } = this.#readBranch();
		const modelKey = promptCacheModelKey(model, undefined);
		const keep = (message: AgentMessage) => {
			if (message.role !== "custom" || message.customType !== SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE) return true;
			const details = promptChangeDetails(message);
			return details?.modelKey === modelKey && details.epoch === epoch;
		};
		return messages.every(keep) ? messages : messages.filter(keep);
	}
}
