/**
 * Resource probe for the OTLP trace exporter, run as a subprocess by
 * telemetry-export.test.ts (initTelemetryExport() registers a process-global
 * provider, so each resource needs a process of its own).
 *
 * Stands up a loopback OTLP/proto receiver, exports one span with the
 * OTEL_RESOURCE_ATTRIBUTES the test gives, decodes the resource of the captured
 * ExportTraceServiceRequest, and prints its string attributes as one JSON object.
 */

import {
	allowTelemetryReceiverForTests,
	flushTelemetryExport,
	initTelemetryExport,
	isTelemetryExportEnabled,
} from "@oh-my-pi/pi-coding-agent/telemetry-export";
import { trace } from "@opentelemetry/api";

let body: Uint8Array | undefined;
const server = Bun.serve({
	port: 0,
	async fetch(req) {
		if (req.method === "POST" && new URL(req.url).pathname.endsWith("/v1/traces")) {
			body = new Uint8Array(await req.arrayBuffer());
			return new Response('{"partialSuccess":{}}', {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return new Response("not found", { status: 404 });
	},
});

// A test process exports only to a receiver it declared.
allowTelemetryReceiverForTests(`http://localhost:${server.port}`);
process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://localhost:${server.port}/v1/traces`;

await initTelemetryExport(true);
if (!isTelemetryExportEnabled()) {
	console.error("PROBE: provider did not register");
	await server.stop(true);
	process.exit(2);
}

trace.getTracer("@oh-my-pi/pi-agent-core").startSpan("agent.llm_call").end();
await flushTelemetryExport();
await server.stop(true);

if (!body) {
	console.error("PROBE: no span reached the receiver");
	process.exit(1);
}

/** The length-delimited fields of one protobuf message, by field number; other wire types are skipped. */
function lengthDelimited(message: Uint8Array): { field: number; bytes: Uint8Array }[] {
	const found: { field: number; bytes: Uint8Array }[] = [];
	let at = 0;
	const varint = (): number => {
		let value = 0;
		for (let scale = 1; ; scale *= 128) {
			const byte = message[at++];
			if (byte === undefined) throw new Error("truncated varint");
			value += (byte & 0x7f) * scale;
			if (byte < 0x80) return value;
		}
	};
	while (at < message.length) {
		const tag = varint();
		const wire = tag % 8;
		if (wire === 0) varint();
		else if (wire === 1) at += 8;
		else if (wire === 5) at += 4;
		else if (wire === 2) {
			const length = varint();
			found.push({ field: Math.floor(tag / 8), bytes: message.subarray(at, at + length) });
			at += length;
		} else throw new Error(`unsupported wire type ${wire}`);
	}
	return found;
}

const text = new TextDecoder();
const attributes: Record<string, string> = {};
// ExportTraceServiceRequest.resource_spans = 1, ResourceSpans.resource = 1, Resource.attributes = 1,
// KeyValue.key = 1 and .value = 2, AnyValue.string_value = 1.
for (const resourceSpans of lengthDelimited(body).filter(f => f.field === 1)) {
	for (const resource of lengthDelimited(resourceSpans.bytes).filter(f => f.field === 1)) {
		for (const keyValue of lengthDelimited(resource.bytes).filter(f => f.field === 1)) {
			let key: string | undefined;
			let value: string | undefined;
			for (const part of lengthDelimited(keyValue.bytes)) {
				if (part.field === 1) key = text.decode(part.bytes);
				if (part.field === 2) {
					for (const any of lengthDelimited(part.bytes)) if (any.field === 1) value = text.decode(any.bytes);
				}
			}
			if (key !== undefined && value !== undefined) attributes[key] = value;
		}
	}
}

console.log(JSON.stringify(attributes));
