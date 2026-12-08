// Browser diagnostic identities, central-log metadata, and test-owned inherited-stderr mirrors.
import * as fs from "node:fs";
import * as os from "node:os";
import { isMainThread, threadId } from "node:worker_threads";
import { getLogsDir, logger } from "@oh-my-pi/pi-utils";

const SCHEMA = "infra8093-browser-diagnostic/v1";
export const DIAGNOSTIC_MESSAGE = "Browser diagnostic";
let nextIdentity = 0;
const realm = `${process.pid}:${threadId}:${crypto.randomUUID()}`;
const objects = new WeakMap<object, string>();
const listeners = new WeakMap<object, Set<() => void>>();

/** Realm-local object identity; unlike a registry key this distinguishes replacement handles and workers. */
export function browserDiagnosticId(value: object | undefined): string | null {
	if (!value) return null;
	let id = objects.get(value);
	if (!id) objects.set(value, (id = `${realm}:object:${++nextIdentity}`));
	return id;
}

function identity(file: string) {
	return { stream: `${realm}:stream:${++nextIdentity}`, module: file, file, pid: process.pid, realm,
		thread: { id: threadId, isMainThread } };
}

function locator() {
	return { tmpdir: os.tmpdir(), logsDir: getLogsDir(), currentLogFile: logger.currentLogFile() ?? null,
		ompLogLevel: process.env.OMP_LOG_LEVEL ?? null };
}

/** Read-only conditions, not an attribution of any failure. Call only outside the spawn/readiness-entry interval. */
export function browserDiagnosticLoad(): Record<string, unknown> {
	return { loadavg: os.loadavg(), freeMemory: os.freemem(), totalMemory: os.totalmem(),
		processMemory: process.memoryUsage() };
}

function diagnosticValue(_key: string, value: unknown): unknown {
	if (value === undefined) return { $type: "undefined" };
	if (value instanceof Error) return { ...value, name: value.name, message: value.message,
		cause: value.cause, stack: value.stack };
	return value;
}

/** One origin stream per module/realm (or WorkerCore). All diagnostic reads and emissions stay inside the guard. */
export function createBrowserDiagnostic(file: string) {
	const origin = identity(file);
	let sequence = 0;
	let episodes = 0;
	let failures = 0;
	let deliverySequence = 0;
	const context = (kind: string, episode: string, observation?: () => Record<string, unknown>,
		original?: Record<string, unknown>): Record<string, unknown> | undefined => {
		try {
			return { ...original, browserDiagnostic: { schema: SCHEMA, kind, origin, sequence: ++sequence, episode,
				streamStart: sequence === 1, locator: locator(),
				// Plain error fields survive the existing typed postMessage route; the original context stays untouched.
				observation: JSON.parse(JSON.stringify(observation?.(), diagnosticValue)), diagnosticFailures: failures } };
		} catch {
			failures++;
			return original;
		}
	};
	return {
		stream: origin.stream,
		episode: (kind: string) => `${origin.stream}:${kind}:${++episodes}`,
		context,
		receive(meta: Record<string, unknown> | undefined, observation?: () => Record<string, unknown>): Record<string, unknown> | undefined {
			try {
				const diagnostic = meta?.browserDiagnostic;
				if (!diagnostic || typeof diagnostic !== "object" || !("schema" in diagnostic) || diagnostic.schema !== SCHEMA)
					return meta;
				const previous = "deliveries" in diagnostic && Array.isArray(diagnostic.deliveries) ? diagnostic.deliveries : [];
				return { ...meta, browserDiagnostic: { ...diagnostic, deliveries: [...previous, {
					receiver: origin, deliverySequence: ++deliverySequence, locator: locator(), observation: observation?.(),
					diagnosticFailures: failures,
				}] } };
			} catch { failures++; return meta; }
		},
		record(kind: string, episode: string, observation?: () => Record<string, unknown>): void {
			try {
				logger.warn(DIAGNOSTIC_MESSAGE, context(kind, episode, observation));
				if (!isMainThread) logger.flush();
			} catch { failures++; }
		},
	};
}

/** Passive listeners belong to the observed object, not a registry key that a replacement can reuse. */
export function ownBrowserDiagnosticListener(owner: object, dispose: () => void): void {
	let owned = listeners.get(owner);
	if (!owned) listeners.set(owner, (owned = new Set()));
	owned.add(dispose);
}

export function disposeBrowserDiagnosticListeners(owner: object): void {
	const owned = listeners.get(owner);
	listeners.delete(owner);
	for (const dispose of owned ?? []) {
		try { dispose(); } catch { /* Diagnostic cleanup cannot override resource cleanup. */ }
	}
}

/** Register only from an owning test file, before its gate. Never install a sink in a forwarding worker. */
export function registerBrowserDiagnosticMirror(file: string, probeIdentity: () => Record<string, unknown>): () => void {
	const receiver = identity(file);
	let deliverySequence = 0;
	let failedWrites = 0;
	let failedSerializations = 0;
	let lastLocator: string | undefined;
	let disposed = false;
	const write = (kind: string, fields?: Record<string, unknown>): void => {
		let line: string;
		try {
			line = `OMP_BROWSER_DIAGNOSTIC ${JSON.stringify({ schema: SCHEMA, kind, receiver,
				deliverySequence: ++deliverySequence, episode: receiver.stream, origin: null, originSequence: null,
				locator: locator(), probe: probeIdentity(),
				failedWrites, failedSerializations, ...fields }, diagnosticValue)}\n`;
		} catch { failedSerializations++; return; }
		try {
			if (fs.writeSync(2, line) !== Buffer.byteLength(line)) failedWrites++;
		} catch { failedWrites++; }
	};
	const noteLocator = (): void => {
		try {
			const current = JSON.stringify(locator());
			if (current !== lastLocator) {
				write("locator", { previousLocator: lastLocator === undefined ? null : JSON.parse(lastLocator) });
				lastLocator = current;
			}
		} catch { failedSerializations++; }
	};
	// This record does not depend on opening a rotating log. Null means unset, not an inferred path.
	write("start", { home: process.env.HOME ?? null, invocation: null, owner: file, sinkRegistered: false });
	let unregister: (() => void) | undefined;
	try {
		unregister = logger.registerLogSink(event => {
			try {
				if (!event.context?.browserDiagnostic && event.level !== "warn" && event.level !== "error") return;
				noteLocator();
				const diagnostic = event.context?.browserDiagnostic;
				const origin = diagnostic && typeof diagnostic === "object" ? diagnostic : {};
				write("event", { browserDiagnostic: diagnostic ?? null,
					episode: "episode" in origin ? origin.episode : receiver.stream,
					origin: "origin" in origin ? origin.origin : null,
					originSequence: "sequence" in origin ? origin.sequence : null,
					message: event.message, context: event.context, level: event.level, timestamp: event.timestamp });
			} catch { failedSerializations++; }
		});
		write("registered", { sinkRegistered: true });
	} catch { write("registration-error", { sinkRegistered: false }); }
	noteLocator();
	return () => {
		if (disposed) return;
		disposed = true;
		logger.flush();
		noteLocator();
		let sinkDisposed = false;
		try { unregister?.(); sinkDisposed = unregister !== undefined; } catch { /* Report below. */ }
		write("terminal", { sinkDisposed, lastDeliverySequence: deliverySequence, owner: file });
	};
}
