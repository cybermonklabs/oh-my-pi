/**
 * Inherited-collector probe, run under the test runtime as a subprocess by telemetry-export.test.ts. The parent
 * serves a stand-in for a developer's own loopback collector and names it in `OTEL_EXPORTER_OTLP_ENDPOINT`, as the
 * developer's shell would. Out of process, because a registered exporter is process-global.
 *
 * - no argument: the probe declares no receiver, so nothing may be exported.
 * - `own-receiver`: it serves and declares one for traces only, so logs and metrics still name the inherited
 *   collector and stay off.
 * - `withdrawn`: it declares the inherited collector and withdraws that while the OTLP module loads, so the
 *   destination the check allowed is the one the exporters use.
 *
 * Either way it emits a span, a log record and a metric, flushes, and prints what it observed as one JSON line.
 */
import {
	allowTelemetryReceiverForTests,
	flushTelemetryExport,
	initTelemetryExport,
	isTelemetryExportEnabled,
} from "@oh-my-pi/pi-coding-agent/telemetry-export";
import { isBunTestRuntime, logger } from "@oh-my-pi/pi-utils";
import { metrics, trace } from "@opentelemetry/api";

const mode = process.argv[2];
const inherited = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "";
const ownReceived = new Set<string>();
const ownReceiver =
	mode === "own-receiver"
		? Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(req) {
					if ((await req.arrayBuffer()).byteLength > 0) ownReceived.add(new URL(req.url).pathname);
					return new Response('{"partialSuccess":{}}', {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				},
			})
		: undefined;
if (ownReceiver) {
	const base = `http://127.0.0.1:${ownReceiver.port}`;
	allowTelemetryReceiverForTests(base);
	process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `${base}/v1/traces`;
}

// The declaration is withdrawn while the OTLP module loads: the export must follow the check, not the earlier state.
const declaration = mode === "withdrawn" ? allowTelemetryReceiverForTests(inherited) : undefined;
const init = initTelemetryExport(true);
declaration?.[Symbol.dispose]();
await init;

const enabled = isTelemetryExportEnabled();
trace.getTracer("@oh-my-pi/pi-agent-core").startSpan("inherited-collector-probe").end();
logger.error("inherited-collector probe");
metrics.getMeter("@oh-my-pi/pi-coding-agent").createCounter("inherited_collector_probe").add(1);
await flushTelemetryExport();
await ownReceiver?.stop(true);

console.log(
	`PROBE: ${JSON.stringify({ testRuntime: isBunTestRuntime(), enabled, ownReceived: [...ownReceived].sort() })}`,
);
process.exit(0);
