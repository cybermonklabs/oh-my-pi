/** Validation at the control-protocol boundaries. Module params and results remain opaque. */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { DaemonOp, DaemonRequest } from "./protocol";

function record(value: unknown, name: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${name} must be an object`);
	return value;
}

function field(
	source: Record<string, unknown>,
	key: string,
	type: "string" | "boolean",
	name: string,
	optional = false,
): void {
	if (optional && source[key] === undefined) return;
	if (typeof source[key] !== type) throw new Error(`${name}.${key} must be a ${type}`);
}

function number(source: Record<string, unknown>, key: string, name: string, optional = false, signed = false): void {
	const value = source[key];
	if (optional && value === undefined) return;
	if (typeof value !== "number" || !Number.isFinite(value) || (!signed && value < 0)) {
		throw new Error(`${name}.${key} must be a finite ${signed ? "number" : "non-negative number"}`);
	}
}

function choice(
	source: Record<string, unknown>,
	key: string,
	values: readonly string[],
	name: string,
	optional = false,
): void {
	const value = source[key];
	if (optional && value === undefined) return;
	if (typeof value !== "string" || !values.includes(value)) {
		throw new Error(`${name}.${key} must be one of ${values.join(", ")}`);
	}
}

function strings(value: unknown, name: string): void {
	if (!Array.isArray(value) || !value.every(item => typeof item === "string")) {
		throw new Error(`${name} must be an array of strings`);
	}
}

function scope(value: unknown, name: string): void {
	const source = record(value, name);
	choice(source, "kind", ["global", "project", "session"], name);
	if (source.kind === "project") field(source, "dir", "string", name);
	if (source.kind === "session") field(source, "id", "string", name);
}

function unitRef(value: unknown): void {
	if (typeof value === "string") return;
	const source = record(value, "request.unit");
	field(source, "kind", "string", "request.unit");
	field(source, "key", "string", "request.unit");
	scope(source.scope, "request.unit.scope");
}

function policy(value: unknown, partial: boolean): void {
	const source = record(value, "policy");
	choice(source, "hold", ["leases", "persist", "detached"], "policy", partial);
	number(source, "idleMs", "policy", partial);
	choice(source, "onIdle", ["stop", "flush-stop"], "policy", partial);
	number(source, "cap", "policy", true);
	choice(source, "restart", ["no", "on-failure", "always"], "policy", partial);
	choice(source, "survive", ["exec", "detached", "none"], "policy", partial);
}

function proc(value: unknown): void {
	const source = record(value, "proc");
	field(source, "application", "string", "proc");
	strings(source.args, "proc.args");
	const env = record(source.env, "proc.env");
	if (!Object.values(env).every(value => typeof value === "string"))
		throw new Error("proc.env values must be strings");
	field(source, "cwd", "string", "proc");
	field(source, "pty", "boolean", "proc");
	field(source, "notify", "string", "proc", true);
	if (source.ready !== undefined) {
		const ready = record(source.ready, "proc.ready");
		field(ready, "log", "string", "proc.ready", true);
		field(ready, "host", "string", "proc.ready", true);
		number(ready, "port", "proc.ready", true);
		number(ready, "timeoutMs", "proc.ready");
	}
}

/** Preserve additive fields: validate known fields without rebuilding or stripping the request. */
export function parseDaemonRequest(value: unknown): DaemonRequest {
	const source = record(value, "request");
	field(source, "id", "string", "request");
	field(source, "op", "string", "request");
	switch (source.op) {
		case "open":
		case "register":
			field(source, "kind", "string", "request");
			field(source, "key", "string", "request");
			scope(source.scope, "request.scope");
			field(source, "label", "string", "request", source.op === "open");
			if (source.op === "register") {
				number(source, "pid", "request");
				break;
			}
			for (const key of ["owner", "unitId", "generation"]) field(source, key, "string", "request", true);
			for (const key of ["replace", "awaitReady", "lease"]) field(source, key, "boolean", "request", true);
			number(source, "startedAt", "request", true);
			number(source, "adopt", "request", true);
			if (source.proc !== undefined) proc(source.proc);
			if (source.policy !== undefined) policy(source.policy, true);
			break;
		case "list":
			if (source.scope !== undefined) scope(source.scope, "request.scope");
			field(source, "kind", "string", "request", true);
			break;
		case "release":
			field(source, "lease", "string", "request");
			break;
		case "stop":
			unitRef(source.unit);
			number(source, "timeoutMs", "request");
			field(source, "generation", "string", "request", true);
			break;
		case "describe":
		case "detach":
		case "restart":
		case "unregister":
			unitRef(source.unit);
			break;
		case "mode":
			unitRef(source.unit);
			choice(source, "mode", ["persist", "session", "detached"], "request");
			break;
		case "logs":
			unitRef(source.unit);
			for (const key of ["lines", "timeoutMs"]) number(source, key, "request");
			number(source, "cursor", "request", true);
			for (const key of ["head", "follow"]) field(source, key, "boolean", "request");
			field(source, "grep", "string", "request", true);
			break;
		case "wait":
			unitRef(source.unit);
			choice(source, "for", ["ready", "exit"], "request");
			number(source, "timeoutMs", "request");
			field(source, "pattern", "string", "request", true);
			break;
		case "send":
			unitRef(source.unit);
			field(source, "data", "string", "request", true);
			choice(source, "signal", ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGKILL"], "request", true);
			break;
		case "cancel":
			field(source, "requestId", "string", "request");
			break;
		case "call":
			field(source, "module", "string", "request");
			field(source, "method", "string", "request");
			if (source.unit !== undefined) unitRef(source.unit);
			break;
		case "attach":
			unitRef(source.unit);
			field(source, "channel", "string", "request", true);
			break;
		case "subscribe":
			field(source, "subscriptionId", "string", "request");
			strings(source.owners, "request.owners");
			for (const key of ["detachedOwners", "acks", "replays", "unsubscribes"]) {
				if (source[key] !== undefined) strings(source[key], `request.${key}`);
			}
			break;
		case "ping":
		case "watch":
		case "upgrade":
		case "shutdown":
			break;
		default:
			throw new Error("Unknown daemon operation");
	}
	return source as unknown as DaemonRequest;
}

export function validateUnitSnapshot(value: unknown): void {
	const source = record(value, "unit");
	for (const key of ["id", "kind", "key", "label", "generation"]) field(source, key, "string", "unit");
	scope(source.scope, "unit.scope");
	choice(source, "state", ["starting", "running", "ready", "restarting", "stopping", "exited", "failed"], "unit");
	if (
		!Array.isArray(source.pids) ||
		!source.pids.every(pid => typeof pid === "number" && Number.isFinite(pid) && pid >= 0)
	) {
		throw new Error("unit.pids must be an array of finite non-negative numbers");
	}
	for (const key of ["createdAt", "startedAt"]) number(source, key, "unit", false, true);
	for (const key of ["restartCount", "outputBytes", "leases"]) number(source, key, "unit");
	for (const key of ["readyAt", "exitedAt", "exitCode", "idleAt"]) number(source, key, "unit", true, true);
	for (const key of ["owner", "readyMatch", "exitReason", "command", "cwd"])
		field(source, key, "string", "unit", true);
	if (
		source.processStart !== undefined &&
		(typeof source.processStart !== "string" || source.processStart.length === 0)
	) {
		throw new Error("unit.processStart must be a non-empty string");
	}
	field(source, "supervised", "boolean", "unit");
	field(source, "adopted", "boolean", "unit", true);
	if (
		source.readyPending !== undefined &&
		(!Array.isArray(source.readyPending) || !source.readyPending.every(item => item === "log" || item === "port"))
	) {
		throw new Error("unit.readyPending must contain log or port");
	}
	policy(source.policy, false);
}

/** Generic opens may deliberately omit a lease; browser consumers enforce their own stronger contract. */
export function validateDaemonResult(op: DaemonOp["op"], value: unknown): void {
	if (op === "list") {
		const source = record(value, "result");
		if (!Array.isArray(source.units)) throw new Error("result.units must be an array");
		for (const unit of source.units) validateUnitSnapshot(unit);
		return;
	}
	switch (op) {
		case "open":
		case "describe":
		case "stop":
		case "detach":
		case "restart":
		case "mode":
		case "logs":
		case "wait":
		case "send":
		case "attach":
		case "register": {
			const source = record(value, "result");
			validateUnitSnapshot(source.unit);
			if (op === "open") {
				field(source, "created", "boolean", "result");
				field(source, "lease", "string", "result", true);
				// This existing signed timing hint is not a timeout or policy bound.
				number(source, "launchedMsAgo", "result", true, true);
			}
			if (op === "describe" && source.proc !== undefined) proc(source.proc);
			return;
		}
		case "release":
			record(value, "result");
	}
}
