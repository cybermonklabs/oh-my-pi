import { modelCallScopeOwner, runInModelCallScope } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { context as otelContext, TraceFlags, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";

/** The session whose async contexts a log record was written in, per context; a field is absent for none. */
export interface RecordContexts {
	log?: string;
	span?: string;
	owner?: string;
}

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";

const spanIdOf = (sessionId: string): string => Buffer.from(sessionId).toString("hex").padEnd(16, "0").slice(0, 16);
const sessionOfSpanId = (spanId: string): string => Buffer.from(spanId, "hex").toString().replace(/\0+$/, "");

/** Runs `fn` in each per-session async context omp sets: log fields, the active trace span and the model-call scope. */
export function inSession<R>(sessionId: string, fn: () => R): R {
	const span = trace.wrapSpanContext({
		traceId: TRACE_ID,
		spanId: spanIdOf(sessionId),
		traceFlags: TraceFlags.SAMPLED,
	});
	return otelContext.with(trace.setSpan(otelContext.active(), span), () =>
		logger.withContext({ sessionId }, () => runInModelCallScope({ ownerSessionId: () => sessionId }, fn)),
	);
}

/**
 * Propagates trace context as omp's telemetry does and records, for each log record whose message starts with
 * `prefix`, the session of each async context it is written in. Dispose to stop. A context manager that an earlier
 * test left registered is used as it is; a caller's control record, which must show the span, proves it propagates.
 */
export function watchRecordContexts(prefix: string): { seen: RecordContexts[] } & Disposable {
	const manager = new AsyncLocalStorageContextManager().enable();
	const ours = otelContext.setGlobalContextManager(manager);
	if (!ours) manager.disable();
	const seen: RecordContexts[] = [];
	const off = logger.registerLogSink(event => {
		if (!event.message.startsWith(prefix)) return;
		const spanId = trace.getSpan(otelContext.active())?.spanContext().spanId;
		const log = event.context?.sessionId;
		seen.push({
			...(typeof log === "string" ? { log } : {}),
			...(spanId ? { span: sessionOfSpanId(spanId) } : {}),
			...(modelCallScopeOwner() ? { owner: modelCallScopeOwner() } : {}),
		});
	});
	return {
		seen,
		[Symbol.dispose]() {
			off();
			if (ours) otelContext.disable();
		},
	};
}
