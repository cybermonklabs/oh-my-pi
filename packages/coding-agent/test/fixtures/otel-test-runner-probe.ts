/**
 * Run by telemetry-export.test.ts as a test run of its own, with `NODE_ENV` set to something other than `test` and
 * without the test-child marker, so only Bun's runner itself says this is a test process. It declares no receiver, so
 * the collector its environment names must get nothing. Out of process, because a registered exporter is
 * process-global, and under the runner, because that is the state being tested.
 */
import { it } from "bun:test";
import {
	flushTelemetryExport,
	initTelemetryExport,
	isTelemetryExportEnabled,
} from "@oh-my-pi/pi-coding-agent/telemetry-export";
import { isBunTestRunner, isBunTestRuntime, logger } from "@oh-my-pi/pi-utils";
import { metrics, trace } from "@opentelemetry/api";

it("starts the agent's telemetry export", async () => {
	await initTelemetryExport(true);
	const enabled = isTelemetryExportEnabled();
	trace.getTracer("@oh-my-pi/pi-agent-core").startSpan("test-runner-probe").end();
	logger.error("test-runner probe");
	metrics.getMeter("@oh-my-pi/pi-coding-agent").createCounter("test_runner_probe").add(1);
	await flushTelemetryExport();
	console.log(`PROBE: ${JSON.stringify({ runner: isBunTestRunner(), runtime: isBunTestRuntime(), enabled })}`);
});
