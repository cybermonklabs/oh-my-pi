import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { ModelUsageEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { cfgSessionMaxCost, cfgSessionWarnCost } from "./settings";

/** `notice` source of cost-gate warnings and refusals. */
export const COST_GATE_NOTICE_SOURCE = "cost-gate";

/** A model request the cost gate refused to send. */
export interface CostCapRefusal {
	/** Session-tree spend in USD when the request was refused. */
	readonly spent: number;
	/** The `session.maxCost` cap in USD. */
	readonly cap: number;
	readonly message: string;
}

/** Rejects a model request the cost gate refused (the caller sends nothing). */
export class CostCapError extends Error {
	constructor(readonly refusal: CostCapRefusal) {
		super(refusal.message);
		this.name = "CostCapError";
	}
}

function usd(amount: number): string {
	return `$${amount.toFixed(amount < 0.01 ? 4 : 2)}`;
}

/**
 * The spend surface a session tree shares. {@link CostGate} implements it for the
 * root; a subagent worker holds a remote implementation that charges the root's
 * gate (`thread/services/runtime-remote.ts`).
 */
export interface CostGateApi {
	/** Session-tree spend in USD. */
	readonly spent: number;
	/** Whether `session.maxCost` is set, so requests can be refused at all. */
	readonly capped: boolean;
	/** Calls `onChange` after `session.maxCost` changes; returns the unsubscribe. */
	onCapChange(onChange: () => void): () => void;
	/** The refusal for the next model request, or `undefined` to send it. */
	check(): CostCapRefusal | undefined;
	/** Throws {@link CostCapError} when the next model request must not be sent. */
	admit(): void;
	/** Adds a finished response's cost. */
	record(cost: number): void;
	/** Records the response's cost once the provider finishes producing it. */
	meter(stream: AssistantMessageEventStream): AssistantMessageEventStream;
}

/**
 * Running spend of one session tree: the root session, its subagents, and
 * their side requests share one gate. The total starts from the root's
 * recorded spend (so a resumed session keeps its history) and adds every
 * response's cost as it finishes. Thresholds are read from the root's
 * settings on each check, so setting or changing `session.warnCost` /
 * `session.maxCost` applies to the next request.
 */
export class CostGate implements CostGateApi {
	readonly #settings: Settings;
	readonly #warn: (message: string) => void;
	#spent: number;
	#warned: boolean;

	constructor(settings: Settings, recordedSpend: number, warn: (message: string) => void) {
		this.#settings = settings;
		this.#warn = warn;
		this.#spent = recordedSpend;
		const warnCost = cfgSessionWarnCost.get(settings);
		// A session resumed past its warning threshold was warned in the run that crossed it.
		this.#warned = warnCost !== undefined && recordedSpend >= warnCost;
	}

	get spent(): number {
		return this.#spent;
	}

	/** Whether `session.maxCost` is set, so requests can be refused at all. */
	get capped(): boolean {
		return cfgSessionMaxCost.get(this.#settings) !== undefined;
	}

	/** Calls `onChange` after `session.maxCost` changes in the gate's settings; returns the unsubscribe. */
	onCapChange(onChange: () => void): () => void {
		return cfgSessionMaxCost.listen(this.#settings, () => onChange());
	}

	/** The refusal for the next model request, or `undefined` to send it. */
	check(): CostCapRefusal | undefined {
		const cap = cfgSessionMaxCost.get(this.#settings);
		if (cap === undefined || this.#spent < cap) return undefined;
		return {
			spent: this.#spent,
			cap,
			message: `Cost cap reached: this session spent ${usd(this.#spent)} of its ${usd(cap)} cap (--max-cost / session.maxCost), so the next model request was not sent.`,
		};
	}

	/** Throws {@link CostCapError} when the next model request must not be sent. */
	admit(): void {
		const refusal = this.check();
		if (refusal) throw new CostCapError(refusal);
	}

	/** Adds a finished response's cost; warns once when the total first reaches `session.warnCost`. */
	record(cost: number): void {
		if (!(cost > 0)) return;
		this.#spent += cost;
		const warnCost = cfgSessionWarnCost.get(this.#settings);
		if (this.#warned || warnCost === undefined || this.#spent < warnCost) return;
		this.#warned = true;
		this.#warn(
			`Cost warning: this session has spent ${usd(this.#spent)}, past its ${usd(warnCost)} warning threshold (--warn-cost / session.warnCost).`,
		);
	}

	/** Records the response's cost once the provider finishes producing it. */
	meter(stream: AssistantMessageEventStream): AssistantMessageEventStream {
		stream.result().then(
			message => this.record(message.usage.cost.total),
			() => {},
		);
		return stream;
	}
}

/**
 * Wraps a stream function so each request passes the gate current when it is
 * sent, and adds its cost to that gate. Wrap the function that sends one
 * provider attempt (inside concurrency slots and retry loops), so a request
 * that waited for a slot or retries is checked when it actually goes out.
 */
export function guardStreamFn(streamFn: StreamFn, currentGate: () => CostGateApi | undefined): StreamFn {
	return (model, context, options) => {
		const gate = currentGate();
		if (!gate) return streamFn(model, context, options);
		const refusal = gate.check();
		if (refusal) return Promise.reject(new CostCapError(refusal));
		const stream = streamFn(model, context, options);
		return stream instanceof Promise ? stream.then(sent => gate.meter(sent)) : gate.meter(stream);
	};
}

/** The session journal a side request's cost is written to, as a `model_usage` entry of the session that asked. */
export type CostLedger = Pick<SessionManager, "appendSideCallUsage" | "getSessionId" | "getLeafId">;

/** A side request's reported usage, as its `model_usage` entry records it. */
export type SideCallUsage = Pick<
	ModelUsageEntry,
	"purpose" | "api" | "provider" | "model" | "usage" | "stopReason" | "errorMessage"
>;

/** Charges one admitted side request's reported usage; see {@link admitSideCall}. */
export type SideCallCharge = (call: SideCallUsage) => void;

/**
 * Admits one side request (a request the session's own stream does not send) in the step that sends it, and returns
 * how to charge it. A session-bound sender (`gate` given) sends nothing before its session's gate exists, and nothing
 * once the session crossed `session.maxCost` ({@link CostCapError}).
 *
 * The charge goes to the session current at admission, whatever the session did while the reply was on its way: to
 * the gate that admitted the request; to that session's journal through `ledger` (the file it was left at, after
 * `/new` or a switch, which a reopen waits for), so a gate rebuilt from the session's recorded usage counts it; and to
 * the session's current gate when the session is current again under a gate rebuilt before the reply came. A session
 * that was never written to storage (an in-memory one) keeps the charge only in the gate that admitted it.
 */
export function admitSideCall(
	gate: (() => CostGateApi | undefined) | undefined,
	ledger: CostLedger | undefined,
): SideCallCharge {
	const admitted = gate?.();
	if (gate && !admitted)
		throw new Error("The session's cost gate is not built yet, so the model request was not sent.");
	admitted?.admit();
	const owner = ledger && { sessionId: ledger.getSessionId(), parentId: ledger.getLeafId() };
	return call => {
		const cost = call.usage.cost.total;
		if (!(cost > 0)) return;
		admitted?.record(cost);
		if (!ledger || !owner) return;
		// The gate of a return to the session before the reply came was seeded from a journal without this charge.
		const current = gate?.();
		if (current && current !== admitted && ledger.getSessionId() === owner.sessionId) current.record(cost);
		const failed = (reason: string) =>
			logger.warn("cost-gate: journaling a side request's usage failed", { purpose: call.purpose, reason });
		ledger.appendSideCallUsage(call, owner).then(
			outcome => {
				if (outcome === "refused") failed("the session that made the request is not writable here");
			},
			error => failed(error instanceof Error ? error.message : String(error)),
		);
	};
}
