import * as fs from "node:fs";

const traceModel = Bun.env.PI_ANTHROPIC_CACHE_TRACE_MODEL;
const MAX_TRACE_RECORDS = 2048;
const LINUX_PIPE_BUF = 4096;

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
	#fd: number | undefined;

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
			if (this.#fd === undefined) {
				if (process.platform !== "linux" || !fs.fstatSync(2).isFIFO()) {
					this.#stopped = true;
					return;
				}
				// Reopening the pipe gives tracing its own file flags without changing stderr's blocking mode.
				this.#fd = fs.openSync("/proc/self/fd/2", fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
				this.#writeLine(this.#fd, 'anthropic-cache-trace {"phase":"start","seq":0}\n');
			}
			const seq = ++this.#seq;
			if (seq > MAX_TRACE_RECORDS) {
				this.#writeLine(this.#fd, `anthropic-cache-trace {"phase":"limit","seq":${seq}}\n`);
				this.#stop();
				return;
			}
			this.#writeLine(this.#fd, `anthropic-cache-trace ${JSON.stringify({ ...record, seq })}\n`);
		} catch {
			this.#stop();
		}
	}

	#writeLine(fd: number, line: string): void {
		const bytes = Buffer.from(line);
		// A nonblocking Linux pipe writes this whole record or fails without waiting for the reader.
		if (bytes.length > LINUX_PIPE_BUF || fs.writeSync(fd, bytes) !== bytes.length) {
			throw new Error("Incomplete cache trace record");
		}
	}

	#stop(): void {
		this.#stopped = true;
		const fd = this.#fd;
		this.#fd = undefined;
		if (fd === undefined) return;
		try {
			fs.closeSync(fd);
		} catch {
			// A close error must not affect the provider call.
		}
	}
}

let trace: AnthropicCacheTrace | undefined;

export function getAnthropicCacheTrace(modelId: string): AnthropicCacheTrace | undefined {
	if (!traceModel || modelId !== traceModel || trace?.stopped) return undefined;
	return (trace ??= new AnthropicCacheTrace());
}
