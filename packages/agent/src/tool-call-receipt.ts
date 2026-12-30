import { errorText, isRecord, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentToolContext, AgentToolResult } from "./types";

type ToolContent = AgentToolResult["content"];

const RECEIPT_ONLY = Symbol("tool context without a host");

/**
 * The context a caller with no host gives its tool: this call's receipt and nothing else. Before
 * receipts such a caller passed no context, and code that falls back when a tool has no context
 * must still fall back for this one.
 */
export function receiptOnlyToolContext(receipt: ToolCallReceipt): AgentToolContext {
	return Object.assign({ toolCallReceipt: receipt } as AgentToolContext, { [RECEIPT_ONLY]: true });
}

/** The context a host built for this call, or `undefined` when the caller had no host. */
export function hostToolContext<T extends object>(context: T | undefined): T | undefined {
	return context && (context as Record<symbol, unknown>)[RECEIPT_ONLY] !== true ? context : undefined;
}

/** Delegated calls have no publication point that can accept the parent's claims. */
export function withoutToolCallReceipt(context: AgentToolContext | undefined): AgentToolContext | undefined {
	const host = hostToolContext(context);
	if (!host?.toolCallReceipt) return host;
	const { toolCallReceipt: _receipt, ...delegated } = host;
	return delegated;
}

interface ToolContentSnapshot {
	readonly text: readonly string[];
	readonly blocks: readonly string[];
}

export function snapshotToolContent(content: ToolContent): ToolContentSnapshot {
	const text: string[] = [];
	const blocks: string[] = [];
	if (Array.isArray(content)) {
		for (const block of content) {
			if (block?.type === "text" && typeof block.text === "string") {
				const normalized = sanitizeText(block.text);
				text.push(normalized);
				blocks.push(JSON.stringify(["text", normalized]));
			} else if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
				blocks.push(JSON.stringify(["image", block.mimeType, block.data]));
			}
		}
	}
	return { text, blocks };
}

export interface ToolCallClaim {
	readonly resultId: string;
	readonly jobId: string;
	readonly token: unknown;
	abandon(): boolean;
	confirm(claims: readonly ToolCallClaim[]): boolean;
	stripDetails?(details: unknown): unknown;
}

export interface ToolCallDecision {
	readonly kind: "publish" | "withhold";
	readonly result: AgentToolResult;
	readonly claims: readonly ToolCallClaim[];
}

interface ClaimPresentation {
	readonly claim: ToolCallClaim;
	segment?: string;
	hook?: string;
}

interface SpillPresentation {
	readonly blocks: readonly string[];
	stripDetails(details: unknown): unknown;
}

/** A claim stays with its dispatcher through the publication decision. */
export class ToolCallReceipt {
	readonly attemptId = crypto.randomUUID();
	readonly #claims = new Map<string, ClaimPresentation>();
	#selectedHookDetails = false;
	#spill?: SpillPresentation;
	#failedSpill = false;
	#spillFile?: { remove: () => Promise<void>; keep: () => void };
	#cleanup?: Promise<void>;
	#decision?: ToolCallDecision;
	#settled = false;
	#toolDetailsIsError: boolean | undefined;

	constructor(
		readonly toolCallId: string,
		readonly onRunEnd?: (cleanup: () => void) => void,
	) {}

	get closed(): boolean {
		return this.#settled || this.#decision !== undefined;
	}

	get claims(): readonly ToolCallClaim[] {
		return Array.from(this.#claims.values(), entry => entry.claim);
	}

	register(claim: ToolCallClaim): boolean {
		if (this.closed || this.#claims.has(claim.resultId)) return false;
		this.#claims.set(claim.resultId, { claim });
		this.onRunEnd?.(() => {
			if (this.#abandon(claim)) {
				logger.warn("Unpublished foreground result returned at run end", {
					toolCallId: this.toolCallId,
					resultId: claim.resultId,
				});
			}
		});
		return true;
	}

	unregister(resultId: string): void {
		if (this.closed) return;
		const entry = this.#claims.get(resultId);
		if (!entry) return;
		this.#claims.delete(resultId);
		this.#abandon(entry.claim);
	}

	present(resultId: string, segment: string): void {
		const entry = this.#claims.get(resultId);
		if (!this.closed && entry) entry.segment = sanitizeText(segment);
	}

	get toolDetailsIsError(): boolean | undefined {
		return this.#toolDetailsIsError;
	}

	captureToolDetails(details: unknown): void {
		this.#toolDetailsIsError ??= isRecord(details) && details.isError === true;
	}

	trackSpill(remove: () => Promise<void>, keep: () => void): void {
		if (this.#settled) {
			void this.#cleanSpill(remove);
			return;
		}
		this.#spillFile = { remove, keep };
	}

	presentSpill(content: ToolContent, stripDetails: SpillPresentation["stripDetails"]): void {
		if (!this.closed) this.#spill = { blocks: snapshotToolContent(content).blocks, stripDetails };
	}

	failSpill(): void {
		if (!this.closed) this.#failedSpill = true;
	}

	preserveHookDetails(): void {
		if (!this.closed) this.#selectedHookDetails = true;
	}

	recordHook(name: string, before: ToolContentSnapshot, after: ToolContent, detailsReturned: boolean): void {
		if (this.closed || this.#claims.size === 0) return;
		if (detailsReturned) this.#selectedHookDetails = true;
		const output = snapshotToolContent(after);
		for (const entry of this.#claims.values()) {
			if (!entry.hook && this.#contains(before, entry.segment) && !this.#contains(output, entry.segment)) {
				entry.hook = name;
			}
		}
	}

	pendingDeliveryResult(): AgentToolResult {
		const jobs = Array.from(new Set(this.claims.map(claim => claim.jobId))).join(", ");
		return {
			content: [{ type: "text", text: `Result pending delivery for jobs ${jobs}; each arrives once by push.` }],
		};
	}

	decide(result: AgentToolResult): ToolCallDecision {
		if (this.#decision) return this.#decision;
		const claims = this.claims;
		if (claims.length === 0) {
			return (this.#decision = { kind: "publish", result, claims });
		}
		const output = snapshotToolContent(result.content);
		const entries = Array.from(this.#claims.values());
		if (
			this.#settled ||
			this.#failedSpill ||
			entries.some(entry => !entry.hook && !this.#contains(output, entry.segment))
		) {
			return (this.#decision = {
				kind: "withhold",
				result: this.pendingDeliveryResult(),
				claims: [],
			});
		}
		const replaced = entries.filter(entry => entry.hook !== undefined);
		let details: unknown = result.details;
		if (!this.#selectedHookDetails && replaced.length > 0) {
			for (const { claim } of replaced) {
				if (claim.stripDetails) details = claim.stripDetails(details);
			}
			if (this.#spill) details = this.#spill.stripDetails(details);
			result = { ...result, details };
		}
		return (this.#decision = { kind: "publish", result, claims });
	}

	confirm(decision: ToolCallDecision): boolean {
		if (this.#settled || decision !== this.#decision || decision.kind !== "publish") return false;
		const first = decision.claims[0];
		return (!first || first.confirm(decision.claims)) && this.publish(decision);
	}

	publish(decision: ToolCallDecision): boolean {
		if (this.#settled || decision !== this.#decision || decision.kind !== "publish") return false;
		this.#settled = true;
		this.#spillFile?.keep();
		this.#spillFile = undefined;
		for (const { claim, hook } of this.#claims.values()) {
			if (hook)
				logger.info("Tool result replaced by hook", {
					toolCallId: this.toolCallId,
					resultId: claim.resultId,
					hook,
				});
		}
		return true;
	}

	/** Release claims synchronously. A spill that is still saving owns its cleanup promise. */
	discard(): Promise<void> {
		if (this.#settled) return this.#cleanup ?? Promise.resolve();
		this.#settled = true;
		for (const { claim } of this.#claims.values()) this.#abandon(claim);
		const remove = this.#spillFile?.remove;
		this.#spillFile = undefined;
		return (this.#cleanup = remove ? this.#cleanSpill(remove) : Promise.resolve());
	}

	#contains(content: ToolContentSnapshot, segment: string | undefined): boolean {
		if (!this.#spill) return !!segment && content.text.some(text => text.includes(segment));
		const { blocks } = this.#spill;
		let next = 0;
		for (const block of content.blocks) {
			if (block === blocks[next]) next++;
		}
		return blocks.length > 0 && next === blocks.length;
	}

	#abandon(claim: ToolCallClaim): boolean {
		try {
			return claim.abandon();
		} catch (error) {
			logger.warn("Tool result discard failed", { resultId: claim.resultId, error: errorText(error) });
			return false;
		}
	}

	async #cleanSpill(remove: () => Promise<void>): Promise<void> {
		try {
			await remove();
		} catch (error) {
			logger.warn("Tool result spill removal failed", { toolCallId: this.toolCallId, error: errorText(error) });
		}
	}
}
