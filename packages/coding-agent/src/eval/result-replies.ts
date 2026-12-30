import { isRecord } from "@oh-my-pi/pi-utils";
import { type ResultId, type ResultOwnerIdentity, sameResultOwner } from "../async/result-custody";
import type { EvalAgentHandleRef, EvalHandleSnapshot } from "./handle-bridge";

export const EVAL_ACCEPT_BRIDGE_NAME = "__accept__";

/** Select the reply in the transport in the same turn that settles its claims. */
export type EvalReplyPublisher = (value: unknown, settle: () => boolean) => boolean;

export interface EvalReplySettlement {
	prepare(): Promise<(publish?: EvalReplyPublisher) => unknown>;
	discard(): Promise<void>;
}

export interface EvalProvisionalReply {
	__ompEvalAccept: string;
}

type RetainedHandle = {
	readonly owner: ResultOwnerIdentity;
	readonly snapshot: EvalHandleSnapshot;
};

/** Owns one run's live receipts and the agent handle values it accepted. */
export class EvalResultReplies {
	readonly #pending = new Map<string, EvalReplySettlement>();
	readonly #active = new Set<() => Promise<void>>();
	readonly #retained = new Map<ResultId, RetainedHandle>();
	#closed = false;

	track(discard: () => Promise<void>): () => void {
		if (this.#closed) {
			void discard();
			throw new Error("Eval run no longer active");
		}
		this.#active.add(discard);
		return () => this.#active.delete(discard);
	}

	hold(settlement: EvalReplySettlement): EvalProvisionalReply {
		if (this.#closed) throw new Error("Eval run no longer active");
		const token = crypto.randomUUID();
		this.#pending.set(token, settlement);
		return { __ompEvalAccept: token };
	}

	async accept(args: unknown, publish?: EvalReplyPublisher): Promise<unknown> {
		const token = isRecord(args) && typeof args.token === "string" ? args.token : undefined;
		const reply = token && this.#pending.get(token);
		if (!token || !reply) throw new Error("Unknown or expired eval result reply");
		this.#pending.delete(token);
		try {
			const finish = await reply.prepare();
			if (this.#closed) throw new Error("Eval run no longer active");
			return finish(publish);
		} finally {
			await reply.discard();
		}
	}

	retain(snapshot: EvalHandleSnapshot, owner: ResultOwnerIdentity): void {
		if (!this.#closed && snapshot.kind === "agent") {
			this.#retained.set(snapshot.resultId, { owner, snapshot: structuredClone(snapshot) });
		}
	}

	readRetained(ref: EvalAgentHandleRef, owner: ResultOwnerIdentity): EvalHandleSnapshot | undefined {
		const held = this.#retained.get(ref.resultId);
		if (!held || !sameResultOwner(held.owner, owner)) return undefined;
		const { snapshot } = held;
		if (
			snapshot.kind === "agent" &&
			snapshot.jobIncarnation === ref.jobIncarnation &&
			snapshot.id === ref.id &&
			snapshot.agentId === ref.agentId
		) {
			return structuredClone(snapshot);
		}
	}

	close(): void {
		this.#closed = true;
		for (const discard of this.#active) void discard();
		this.#active.clear();
		this.#pending.clear();
		this.#retained.clear();
	}
}
