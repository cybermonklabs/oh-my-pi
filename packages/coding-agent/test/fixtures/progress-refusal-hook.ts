// Loaded by progress-refusal-worker.ts before the shipped worker entry. Yield data
// `{ refuse: "class" | "detached" | "getter" }` gets a `value` the worker link refuses to send (a class
// instance, or a detached ArrayBuffer), or an object whose getter throws `{ toString: null, valueOf: null }`
// on its first read only. Progress snapshots and the run's result both carry it, as they would carry such a
// value from a tool_result hook that replaced the yield details.
import { subprocessToolRegistry } from "../../src/task/subprocess-tool-registry";

class RefusedValue {
	readonly tag = "refused";
}

function refusedValue(kind: unknown): unknown {
	if (kind === "class") return new RefusedValue();
	if (kind === "getter") {
		let read = false;
		return {
			get value() {
				if (read) return "later read";
				read = true;
				throw { toString: null, valueOf: null };
			},
		};
	}
	if (kind === "detached") {
		const buffer = new ArrayBuffer(8);
		structuredClone(buffer, { transfer: [buffer] });
		return buffer;
	}
	return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

const getHandler = subprocessToolRegistry.getHandler.bind(subprocessToolRegistry);
subprocessToolRegistry.getHandler = (toolName: string) => {
	const handler = getHandler(toolName);
	const extract = handler?.extractData;
	if (toolName !== "yield" || !handler || !extract) return handler;
	return {
		...handler,
		extractData: event => {
			const out = record(extract(event));
			const data = record(out?.data);
			const value = refusedValue(data?.refuse);
			if (!out || !data || value === undefined) return out;
			return { ...out, data: { ...data, value } };
		},
	};
};
