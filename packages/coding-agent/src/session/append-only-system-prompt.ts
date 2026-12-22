import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { normalizeSystemPrompts } from "@oh-my-pi/pi-ai/utils";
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
		(value.kind === "tag" || isPromptSectionKind(value.kind)) &&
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
	built: unknown;
	reasoningBoundary: unknown;
}

/** The fields of a `system-prompt` record whose blocks hash to its digest, or whose blocks are masked. */
function promptRecord(entry: SessionEntry): PromptRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (!isRecord(data)) return undefined;
	const { modelKey, blocks, digest, built, reasoningBoundary } = data;
	if (typeof digest !== "string" || !isStringList(blocks)) return undefined;
	// A masked record no longer hashes to the live prompt's digest. Replay its stored blocks.
	if (systemPromptDigest(blocks) !== digest && !blocks.some(block => block.includes(MARKER_PREFIX))) return undefined;
	return { modelKey, digest, built, reasoningBoundary };
}

/**
 * Reads the accepted record's `data` once at its position in the current branch view. A whole record returns its own
 * list. Retry can select a still-cold record before the next context build: each use reads through the record cache
 * in `cold-entry-store.ts`. An uncached record is parsed again, with equal values but possibly a different array.
 */
function recordList(
	branch: readonly SessionEntry[],
	position: number | undefined,
	field: "blocks" | "built",
): string[] | undefined {
	if (position === undefined) return undefined;
	const entry = branch[position];
	if (entry.type !== "custom") return undefined;
	const data = entry.data;
	if (!isRecord(data)) return undefined;
	const list = data[field];
	return isStringList(list) ? list : undefined;
}

/**
 * The accepted `system-prompt` records of the branch's current epoch, each by its position in the branch view the scan
 * read, never by its entry, its data or its lists. The scan holds that view only weakly and uses the positions only
 * against the view a read found current: a view grows only at its end, so a position names the same entry for as long
 * as its view is current. Each use reads the list from the entry there ({@link recordList}). So the scan keeps no entry
 * alive, whatever model serves and whichever prune runs: a record that goes cold leaves its blocks to the store, and
 * once the manager replaces the view, or its entry set (a branch into a new session, a new or switched session, a
 * release of its retained entries), the scan holds none of the entries it leaves behind.
 */
interface BranchScan {
	/** The branch view the positions index, held weakly. */
	view: WeakRef<readonly SessionEntry[]>;
	scanned: number;
	epoch: string;
	/** Each model's record of its leading items: its position in the view, by model key. */
	leading: Map<string, number>;
	/**
	 * Each model's record whose `built` holds the same items before any payload hook, where the hook changed them: what
	 * prompt changes compare with. Its position in the view, by model key.
	 */
	built: Map<string, number>;
	/** Each record that names no model: its position in the view, by digest. */
	legacy: Map<string, number>;
	legacyDigest?: string;
}

/** The branch's current epoch, and whether it holds an append-only record, read without any record's blocks. */
interface EpochScan {
	/** The branch view scanned, held weakly as {@link BranchScan.view} is. */
	view: WeakRef<readonly SessionEntry[]>;
	scanned: number;
	epoch: string;
	/** An append-only record (one that names its model) is in the epoch. */
	keyed: boolean;
}

/** Each model's newest reasoning boundary on the branch since its last reset. */
interface BoundaryScan {
	/** The branch view scanned, held weakly as {@link BranchScan.view} is. */
	view: WeakRef<readonly SessionEntry[]>;
	/** The session's body revision when scanned: an in-place rewrite keeps the view and changes the records. */
	revision: number;
	scanned: number;
	boundaries: Map<string, { through: number; epoch: string }>;
}

/** The leading items and section changes of each model since the branch's last compaction or reset. */
export class AppendOnlySystemPrompt {
	#scan: BranchScan | undefined;
	#epochScan: EpochScan | undefined;
	#boundaryScan: BoundaryScan | undefined;

	constructor(private readonly session: SessionManager) {}

	/** Drops every scan, their weak views and record positions, on terminal session disposal. */
	clear(): void {
		this.#scan = undefined;
		this.#epochScan = undefined;
		this.#boundaryScan = undefined;
	}

	/**
	 * The epoch and whether it holds an append-only record, scanned from the same start as {@link #readBranch} without
	 * its per-model maps, validating records only until the first one that names its model: a session on any model asks
	 * before each prune ({@link keepsPrompt}).
	 */
	#readEpoch(): EpochScan {
		const branch = this.session.getBranchView();
		let scan = this.#epochScan;
		if (scan?.view.deref() !== branch) {
			scan = {
				view: new WeakRef(branch),
				scanned: Math.max(branch.findLastIndex(startsEpoch), 0),
				epoch: "",
				keyed: false,
			};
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
		return scan;
	}

	/** Updates the scan and returns the current branch view its positions index for this call. */
	#readBranch(): { scan: BranchScan; branch: readonly SessionEntry[] } {
		const branch = this.session.getBranchView();
		let scan = this.#scan;
		if (scan?.view.deref() !== branch) {
			// From the last compaction or reset, which drops all the loop below read before it: no older record is
			// read, so their bodies stay in the store.
			const start = branch.findLastIndex(startsEpoch);
			scan = {
				view: new WeakRef(branch),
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
					scan.leading.set(record.modelKey, scan.scanned);
					if (isStringList(record.built)) scan.built.set(record.modelKey, scan.scanned);
					else scan.built.delete(record.modelKey);
				} else {
					scan.legacy.set(record.digest, scan.scanned);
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
				if (stored !== undefined && !scan.leading.has(entry.message.promptCacheModelKey)) {
					scan.leading.set(entry.message.promptCacheModelKey, stored);
				}
			}
		}
		return { scan, branch };
	}

	get epoch(): string {
		return this.#readEpoch().epoch;
	}

	leading(model: Model): string[] | undefined {
		const { scan, branch } = this.#readBranch();
		return recordList(branch, scan.leading.get(promptCacheModelKey(model, undefined)), "blocks");
	}

	replaces(model: Model, built: string[], optedIn: boolean, messages: readonly AgentMessage[]): boolean {
		if (!optedIn) return false;
		const { scan, branch } = this.#readBranch();
		const key = promptCacheModelKey(model, undefined);
		const previous =
			recordList(branch, scan.built.get(key), "built") ?? recordList(branch, scan.leading.get(key), "blocks");
		// A compaction can retire the leading record but leave old assistant turns in the request.
		if (!previous)
			return messages.some(
				message =>
					message.role === "assistant" ||
					(message.role === "compactionSummary" && message.providerPayload?.type === "openaiResponsesHistory"),
			);
		const normalized = normalizeSystemPrompts(built);
		const mask = this.session.storeMask();
		const masked = (block: string) => mask?.maskText(block) ?? block;
		return (
			previous.length !== normalized.length ||
			normalized.some((block, i) => masked(block) !== masked(previous[i]!)) ||
			this.change(model, normalized, messages) !== undefined
		);
	}

	replacement(modelKey: string): { position: number; through: number } | undefined {
		const { scan, branch } = this.#readBranch();
		const position = scan.leading.get(modelKey);
		if (position === undefined) return undefined;
		const boundary = promptRecord(branch[position]!)?.reasoningBoundary;
		return isRecord(boundary) && typeof boundary.through === "number"
			? { position, through: boundary.through }
			: undefined;
	}

	/** A boundary outlives compactions: this reads from the last reset on, also records a compaction left cold. */
	reasoningBoundary(model: Model): { through: number; epoch: string } | undefined {
		const branch = this.session.getBranchView();
		let scan = this.#boundaryScan;
		const revision = this.session.bodyRevision;
		if (scan === undefined || scan.view.deref() !== branch || scan.revision !== revision) {
			const start = branch.findLastIndex(entry => entry.type === "reset_boundary");
			scan = { view: new WeakRef(branch), revision, scanned: Math.max(start, 0), boundaries: new Map() };
			this.#boundaryScan = scan;
		}
		for (; scan.scanned < branch.length; scan.scanned++) {
			const entry = branch[scan.scanned];
			if (entry.type === "reset_boundary") {
				scan.boundaries.clear();
				continue;
			}
			if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_CUSTOM_TYPE || !isRecord(entry.data))
				continue;
			const { modelKey, reasoningBoundary } = entry.data;
			if (
				typeof modelKey === "string" &&
				isRecord(reasoningBoundary) &&
				typeof reasoningBoundary.through === "number" &&
				Number.isFinite(reasoningBoundary.through) &&
				typeof reasoningBoundary.epoch === "string"
			) {
				scan.boundaries.set(modelKey, { through: reasoningBoundary.through, epoch: reasoningBoundary.epoch });
			}
		}
		return scan.boundaries.get(promptCacheModelKey(model, undefined));
	}

	hasReasoningBoundary(model: Model): boolean {
		return this.reasoningBoundary(model) !== undefined;
	}

	/** Whether the current epoch holds an append-only record of any model's leading items. */
	keepsPrompt(): boolean {
		return this.#readEpoch().keyed;
	}

	/**
	 * Record the leading developer items a main request sent, once the provider accepted it, with `built`, the same
	 * items before any payload hook, when the hook changed them.
	 */
	record(
		model: Model,
		blocks: string[],
		built: string[],
		reasoningBoundary?: { through: number; epoch: string },
	): void {
		const modelKey = promptCacheModelKey(model, undefined);
		if (reasoningBoundary === undefined && this.#readBranch().scan.leading.has(modelKey)) return;
		const unchanged = built.length === blocks.length && built.every((block, index) => block === blocks[index]);
		this.session.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, {
			modelKey,
			digest: systemPromptDigest(blocks),
			blocks,
			...(unchanged ? {} : { built }),
			...(reasoningBoundary === undefined ? {} : { reasoningBoundary }),
		});
	}

	change(
		model: Model,
		built: readonly string[],
		messages: readonly AgentMessage[],
	): CustomMessage<PromptChangeDetails> | undefined {
		const { scan, branch } = this.#readBranch();
		const { epoch } = scan;
		const modelKey = promptCacheModelKey(model, undefined);
		// A hook's edit stays out of the comparison: the live build has never had it.
		const base =
			recordList(branch, scan.built.get(modelKey), "built") ??
			recordList(branch, scan.leading.get(modelKey), "blocks");
		if (!base) return undefined;
		const mask = this.session.storeMask();
		const masked = (text: string) => mask?.maskText(text) ?? text;
		const told = new Map(
			promptSections(base.map(masked), { includeFrame: true }).map(section => [promptSectionKey(section), section]),
		);
		const cutoff = this.replacement(modelKey)?.through;
		for (const message of messages) {
			if (cutoff !== undefined && message.timestamp <= cutoff) continue;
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
		const { epoch } = this.#readBranch().scan;
		const modelKey = promptCacheModelKey(model, undefined);
		const keep = (message: AgentMessage) => {
			if (message.role !== "custom" || message.customType !== SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE) return true;
			const details = promptChangeDetails(message);
			return details?.modelKey === modelKey && details.epoch === epoch;
		};
		return messages.every(keep) ? messages : messages.filter(keep);
	}
}
