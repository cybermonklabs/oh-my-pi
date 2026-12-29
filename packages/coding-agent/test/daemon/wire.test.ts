import { afterEach, describe, expect, it } from "bun:test";
import type { DaemonOp } from "../../src/daemon/protocol";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { parseDaemonRequest } from "../../src/daemon/wire";
import { TestDaemon } from "../fixtures/daemon-proc-harness";

const OPEN = { id: "correlation", op: "open", kind: "proc", scope: GLOBAL_SCOPE, key: "wire" };

const invalidRequests: Array<{ request: unknown; field: string }> = [
	{ request: { ...OPEN, policy: { idleMs: -1 } }, field: "policy.idleMs" },
	{ request: { ...OPEN, policy: { idleMs: "0" } }, field: "policy.idleMs" },
	{ request: { ...OPEN, policy: { cap: false } }, field: "policy.cap" },
	{ request: { ...OPEN, policy: { idleMs: Infinity } }, field: "policy.idleMs" },
	{ request: { ...OPEN, policy: { idleMs: NaN } }, field: "policy.idleMs" },
	{ request: { ...OPEN, policy: { cap: -1 } }, field: "policy.cap" },
	{ request: { ...OPEN, policy: { hold: "session" } }, field: "policy.hold" },
	{ request: { ...OPEN, policy: { onIdle: "flush" } }, field: "policy.onIdle" },
	{ request: { ...OPEN, policy: { restart: "sometimes" } }, field: "policy.restart" },
	{ request: { ...OPEN, policy: { survive: "yes" } }, field: "policy.survive" },
	{ request: { ...OPEN, lease: "false" }, field: "request.lease" },
	{ request: { ...OPEN, replace: 0 }, field: "request.replace" },
	{ request: { ...OPEN, awaitReady: null }, field: "request.awaitReady" },
	{ request: { ...OPEN, generation: 1 }, field: "request.generation" },
	{ request: { ...OPEN, unitId: 1 }, field: "request.unitId" },
	{ request: { ...OPEN, startedAt: -1 }, field: "request.startedAt" },
	{ request: { ...OPEN, scope: { kind: "project", dir: false } }, field: "request.scope.dir" },
	{ request: { ...OPEN, scope: { kind: "user" } }, field: "request.scope.kind" },
	{
		request: { ...OPEN, proc: { application: "/bin/sh", args: [], env: {}, cwd: "/", pty: "false" } },
		field: "proc.pty",
	},
	{
		request: { ...OPEN, proc: { application: "/bin/sh", args: [], env: { BAD: 1 }, cwd: "/", pty: false } },
		field: "proc.env",
	},
	{ request: { id: "r", op: "release", lease: 1 }, field: "request.lease" },
	{ request: { id: "r", op: "stop", unit: "wire", timeoutMs: -1 }, field: "request.timeoutMs" },
	{ request: { id: "r", op: "wait", unit: "wire", for: "idle", timeoutMs: 0 }, field: "request.for" },
	{ request: { id: "r", op: "mode", unit: "wire", mode: "forever" }, field: "request.mode" },
	{ request: { id: "r", op: "send", unit: "wire", signal: "SIGUSR1" }, field: "request.signal" },
	{ request: { id: "r", op: "describe", unit: { kind: "proc", key: "wire" } }, field: "request.unit.scope" },
];

describe("daemon wire request validation", () => {
	it.each(invalidRequests)("rejects invalid $field before dispatch", ({ request, field }) => {
		expect(() => parseDaemonRequest(request)).toThrow(field);
	});

	it("preserves partial policies, opaque payloads, string fences, optional additions and an explicit lease:false", () => {
		const params = { unit: { processStart: null }, policy: { idleMs: "module-owned" }, payload: [null, 42] };
		for (const hold of ["leases", "persist", "detached"] as const) {
			const parsed = parseDaemonRequest({
				...OPEN,
				kind: "example",
				params,
				policy: { hold, onIdle: "flush-stop" },
				lease: false,
				unitId: "unit",
				generation: "opaque-generation",
				startedAt: 0,
				futureField: { enabled: true },
			});
			if (parsed.op !== "open") throw new Error("wrong operation");
			expect(parsed.lease).toBe(false);
			expect(parsed.policy).toEqual({ hold, onIdle: "flush-stop" });
			expect(parsed.params).toEqual(params);
			expect(parsed.generation).toBe("opaque-generation");
			// The unit fence must not consume the RPC correlation id in this flat protocol.
			expect(parsed.id).toBe("correlation");
			expect(parsed).toHaveProperty("futureField", { enabled: true });
			expect(parsed.unitId).toBe("unit");
		}
		const call = parseDaemonRequest({ id: "call", op: "call", module: "example", method: "opaque", params });
		expect(call.op === "call" && call.params).toEqual(params);
	});
});

let daemon: TestDaemon | undefined;
afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
}, 30_000);

it("rejects malformed fields on a real daemon connection, leaves the board unchanged and keeps serving it", async () => {
	const started = await TestDaemon.start();
	daemon = started.daemon;
	for (const { request, field } of invalidRequests) {
		const { id, ...operation } = request as Record<string, unknown>;
		await expect(started.conn.request(operation as DaemonOp, String(id))).rejects.toThrow(field);
	}
	expect((await started.conn.request({ op: "list" })).units).toEqual([]);
	expect(await started.conn.request({ op: "ping" })).toMatchObject({ pid: daemon.pid });
}, 30_000);
