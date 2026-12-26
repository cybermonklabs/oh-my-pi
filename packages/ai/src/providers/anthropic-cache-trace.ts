import { writeSync } from "node:fs";

const traceModel = Bun.env.PI_ANTHROPIC_CACHE_TRACE_MODEL;
const MAX_TRACE_RECORDS = 2048;

type Boundary = [message: number, block: number, position: number];

export type CacheRestoreDecision =
	| "disabled"
	| "no_owned_marker"
	| "no_checkpoint"
	| "route_mismatch"
	| "expired"
	| "boundary_missing"
	| "boundary_after_tail"
	| "already_reachable"
	| "control_mismatch"
	| "prefix_mismatch"
	| "no_slot"
	| "lifetime_order"
	| "boundary_changed"
	| "bypassed"
	| "used";

export interface CacheRestoreObservation {
	state: number | null;
	checkpoint: number | null;
	restore: CacheRestoreDecision;
	boundary: Boundary | null;
	distanceBefore: number | null;
}

export type CacheAdmissionOutcome =
	| "stored"
	| "renewed"
	| "superseded"
	| "no_boundary"
	| "read_unverified"
	| "expired"
	| "prefix_unavailable";

export type CacheAdmissionSkip =
	| "disabled"
	| "framing"
	| "no_usage"
	| "model_changed"
	| "transformed"
	| "fallback"
	| "stream_error";

type TraceRecord =
	| ({
			phase: "attempt";
			attempt: number;
			status: number | null;
			distanceSent: number | null;
			positions: number[];
			markerCount: number;
	  } & CacheRestoreObservation)
	| {
			phase: "admission";
			attempt: number;
			state: number | null;
			checkpoint: number | null;
			outcome: CacheAdmissionOutcome | "skipped";
			reason: CacheAdmissionSkip | null;
			candidate: Boundary | null;
			rawStop: "absent" | "recognized" | "other" | null;
			messageStop: boolean | null;
			spliced: boolean | null;
			openBlocks: number | null;
			transformations: boolean | null;
	  };

class AnthropicCacheTrace {
	#objects = new WeakMap<object, number>();
	#next = 0;
	#seq = 0;
	#stopped = false;

	get stopped(): boolean {
		return this.#stopped;
	}

	nextAttempt(): number {
		return ++this.#next;
	}

	identity(object: object | undefined): number | null {
		if (!object) return null;
		let id = this.#objects.get(object);
		if (id === undefined) {
			id = ++this.#next;
			this.#objects.set(object, id);
		}
		return id;
	}

	write(record: TraceRecord): void {
		if (this.#stopped) return;
		try {
			// The regular logger can attach ambient session metadata. Keep this stream scalar-only.
			if (this.#seq === 0) writeSync(2, 'anthropic-cache-trace {"phase":"start","seq":0}\n');
			const seq = ++this.#seq;
			if (seq > MAX_TRACE_RECORDS) {
				this.#stopped = true;
				writeSync(2, `anthropic-cache-trace {"phase":"limit","seq":${seq}}\n`);
				return;
			}
			writeSync(2, `anthropic-cache-trace ${JSON.stringify({ ...record, seq })}\n`);
		} catch {
			// A disconnected sink must not affect the model call.
			this.#stopped = true;
		}
	}
}

let trace: AnthropicCacheTrace | undefined;

export function getAnthropicCacheTrace(modelId: string): AnthropicCacheTrace | undefined {
	if (!traceModel || modelId !== traceModel || trace?.stopped) return undefined;
	return (trace ??= new AnthropicCacheTrace());
}
