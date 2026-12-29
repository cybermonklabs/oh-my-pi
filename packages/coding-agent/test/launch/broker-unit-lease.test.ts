// Lease integration tests use real timers across IPC, process exit, reconnect grace and readiness boundaries.
import { describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, IpcServer, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import type { DaemonSnapshot, DaemonSpec } from "@oh-my-pi/pi-tui/tools/daemon";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createDaemonBrokerClient, type DaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint } from "../../src/launch/paths";
import {
	DAEMON_RESUME_LEASE_GRACE_MS,
	type DaemonOpenResult,
	type DaemonOperation,
	type DaemonRpcResult,
	parseDaemonRpcResult,
	parseDaemonWireRequest,
	parseDaemonWireResponse,
} from "../../src/launch/protocol";
import { UnitLease } from "../../src/tools/browser/unit-lease";
import { expectNoBrokerLeft, expectOwnBroker, startBroker } from "./helpers";

const POLICY = { hold: "leases", idleMs: 0, onIdle: "stop" } as const;
const NAME = "omp.browser.headless";
// A real endpoint the old client attaches to, not a fabricated never-acquired browser.
const BROWSER = `
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(request, server) {
    if (server.upgrade(request)) return;
    return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:" + server.port + "/devtools/browser/test" });
  },
  websocket: { message(socket, message) {
    const { id } = JSON.parse(String(message));
    socket.send(JSON.stringify({ id, result: { product: "lease-fixture" } }));
  } }
});
console.error("DevTools listening on ws://127.0.0.1:" + server.port + "/devtools/browser/test");
`;

function browserSpec(projectDir: string, name = NAME): DaemonSpec {
	return {
		name,
		application: process.execPath,
		args: ["-e", BROWSER],
		env: {},
		cwd: projectDir,
		pty: false,
		ready: { log: "DevTools listening on ws://\\S+", timeoutMs: 5_000 },
		restart: "no",
		persist: false,
		detached: false,
	};
}

async function opened(client: DaemonBrokerClient, spec: DaemonSpec): Promise<DaemonOpenResult> {
	const result = await client.request({ op: "open", spec, policy: POLICY });
	if (result.op !== "open" || !result.lease || result.daemon.pid === undefined) {
		throw new Error("The broker did not grant a live browser acquisition");
	}
	return result;
}

async function snapshot(client: DaemonBrokerClient, name = NAME): Promise<DaemonSnapshot> {
	const result = await client.request({ op: "describe", name });
	if (result.op !== "describe") throw new Error(`Unexpected ${result.op}`);
	return result.daemon;
}

async function stopped(client: DaemonBrokerClient, name = NAME, timeoutMs = 5_000): Promise<void> {
	const result = await client.request({ op: "wait", name, for: "exit", timeoutMs });
	if (result.op !== "wait") throw new Error(`Unexpected ${result.op}`);
	expect(result.timedOut).toBe(false);
	expect(["exited", "failed"]).toContain(result.daemon.state);
}

async function withBroker(
	body: (client: DaemonBrokerClient, other: DaemonBrokerClient, project: string, runtime: string) => Promise<void>,
): Promise<void> {
	using dir = TempDir.createSync("@omp-browser-unit-lease-");
	const project = path.join(dir.path(), "project");
	const runtime = path.join(dir.path(), "runtime");
	await fs.mkdir(project);
	const client = await createDaemonBrokerClient(project, { runtimeDir: runtime });
	const other = await createDaemonBrokerClient(project, { runtimeDir: runtime });
	const previousTitle = process.title;
	const broker = await startBroker(client, project, runtime);
	try {
		await client.request({ op: "ping" });
		await expectOwnBroker(runtime);
		await body(client, other, project, runtime);
	} finally {
		other.close();
		await client.request({ op: "shutdown" }).catch(() => undefined);
		client.close();
		await broker.finished;
		process.title = previousTitle;
		await expectNoBrokerLeft(runtime);
	}
}

/** The pre-lease wire API: no capability marker and no unit lease operation. */
async function legacyClient(
	runtime: string,
): Promise<{ request(op: DaemonOperation): Promise<DaemonRpcResult>; close(): void }> {
	const token = (await fs.readFile(path.join(runtime, "broker.token"), "utf8")).trim();
	const socket = await IpcConnection.connect(daemonBrokerEndpoint(runtime), { framing: "lines", timeoutMs: 1_000 });
	const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
	socket.start(
		line => {
			const response = parseDaemonWireResponse(JSON.parse(line));
			const waiting = pending.get(response.id);
			if (!waiting) return;
			pending.delete(response.id);
			if (response.ok) waiting.resolve(response.result);
			else waiting.reject(new Error(response.error));
		},
		() => {
			for (const waiter of pending.values()) waiter.reject(new Error("Legacy connection closed"));
			pending.clear();
		},
	);
	return {
		async request(operation) {
			const id = crypto.randomUUID();
			const deferred = Promise.withResolvers<unknown>();
			pending.set(id, deferred);
			socket.send(JSON.stringify({ id, token, operation }));
			return parseDaemonRpcResult(operation, await deferred.promise);
		},
		close() {
			socket.destroy();
		},
	};
}

/** Attach through the endpoint the old describe/wait API returned, and exchange actual CDP-shaped traffic. */
async function attach(daemon: DaemonSnapshot): Promise<{ ping(): Promise<void>; close(): void }> {
	const endpoint = daemon.readyMatch?.match(/ws:\/\/\S+/)?.[0];
	if (!endpoint) throw new Error("The real browser endpoint was not published");
	const socket = new WebSocket(endpoint);
	const connected = Promise.withResolvers<void>();
	socket.onopen = () => connected.resolve();
	socket.onerror = () => connected.reject(new Error("Browser attach failed"));
	await connected.promise;
	return {
		async ping() {
			const reply = Promise.withResolvers<void>();
			const id = crypto.randomUUID();
			socket.onmessage = event => {
				const value = JSON.parse(String(event.data)) as { id: string; result: { product: string } };
				if (value.id === id && value.result.product === "lease-fixture") reply.resolve();
			};
			socket.send(JSON.stringify({ id, method: "Browser.getVersion" }));
			await reply.promise;
		},
		close() {
			socket.close();
		},
	};
}

/** A live IPC boundary that can hold/refuse open responses while all unit ownership stays with the real broker. */
async function withProxy(
	project: string,
	runtime: string,
	serve: (operation: DaemonOperation) => Promise<DaemonRpcResult>,
	body: (proxy: DaemonBrokerClient) => Promise<void>,
): Promise<void> {
	const proxyDir = path.join(runtime, "proxy");
	const proxy = await createDaemonBrokerClient(project, { runtimeDir: proxyDir });
	const token = (await fs.readFile(path.join(proxyDir, "broker.token"), "utf8")).trim();
	const sockets = new Set<IpcConnection>();
	const server = await IpcServer.listen(daemonBrokerEndpoint(proxyDir), { framing: "lines" }, socket => {
		sockets.add(socket);
		socket.start(
			line => {
				const request = parseDaemonWireRequest(JSON.parse(line));
				if (request.token !== token) throw new Error("Wrong proxy token");
				void serve(request.operation).then(
					result => {
						socket.send(JSON.stringify({ id: request.id, ok: true, result }));
					},
					error => {
						socket.send(JSON.stringify({ id: request.id, ok: false, error: String(error) }));
					},
				);
			},
			() => {
				sockets.delete(socket);
			},
		);
	});
	try {
		await body(proxy);
	} finally {
		proxy.close();
		for (const socket of sockets) socket.destroy();
		await server.close();
	}
}

describe("connection-owned browser leases on the Sami broker", () => {
	it.each([
		["legacy", false],
		["current", true],
	] as const)(
		"starts a complete-environment request through a %s broker",
		async (_label, completeEnv) => {
			const warn = spyOn(logger, "warn");
			try {
				await withBroker(async (broker, _other, project, runtime) => {
					const modes: (string | undefined)[] = [];
					await withProxy(
						project,
						runtime,
						async operation => {
							if (operation.op === "ping") {
								return { op: "ping", projectDir: project, ...(completeEnv ? { completeEnv } : {}) };
							}
							if (operation.op === "start" || operation.op === "open") {
								modes.push(operation.spec.envMode);
								expect(Object.hasOwn(operation.spec, "envMode")).toBe(completeEnv);
							}
							return broker.request(operation);
						},
						async client => {
							const spec = { ...browserSpec(project), envMode: "complete" } as const;
							const started = await client.request({ op: "start", spec: { ...spec, name: "compat-start" } });
							expect(started.op === "start" && started.daemon.readyAt).toBeGreaterThan(0);
							const opened = await client.request({ op: "open", spec, policy: POLICY });
							expect(opened.op === "open" && opened.created && opened.daemon.readyAt).toBeGreaterThan(0);
						},
					);
					expect(modes).toEqual(completeEnv ? ["complete", "complete"] : [undefined, undefined]);
				});
				const warnings = warn.mock.calls.filter(([message]) => message.includes("complete-environment support"));
				expect(warnings).toHaveLength(completeEnv ? 0 : 1);
			} finally {
				warn.mockRestore();
			}
		},
		20_000,
	);

	it("converges concurrent opens, rejects another socket's release, and stops only after the last owned lease", async () => {
		await withBroker(async (client, other, project) => {
			const spec = browserSpec(project);
			const [first, second] = await Promise.all([opened(client, spec), opened(other, spec)]);
			expect([first.created, second.created].sort()).toEqual([false, true]);
			expect(first.daemon.pid).toBe(second.daemon.pid);
			const processRef = Process.fromPid(first.daemon.pid!);
			await other.request({ op: "release", lease: first.lease! });
			await client.request({ op: "release", lease: first.lease! });
			await client.request({ op: "release", lease: first.lease! });
			const held = await other.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 150 });
			expect(held.op === "wait" && held.timedOut).toBe(true);
			expect((await snapshot(client)).pid).toBe(first.daemon.pid);
			await other.request({ op: "release", lease: second.lease! });
			await stopped(client);
			expect(processRef?.status()).not.toBe("running");
		});
	}, 20_000);

	it("keeps an old client's real no-policy browser alive when a new adopter releases", async () => {
		await withBroker(async (client, _other, project, runtime) => {
			const legacy = await legacyClient(runtime);
			let browser: { ping(): Promise<void>; close(): void } | undefined;
			try {
				const created = await legacy.request({ op: "start", spec: browserSpec(project) });
				if (created.op !== "start") throw new Error("Legacy browser was not started");
				browser = await attach(created.daemon);
				await browser.ping();
				const acquisition = await opened(client, browserSpec(project));
				expect(acquisition.created).toBe(false);
				expect(acquisition.daemon.id).toBe(created.daemon.id);
				await client.request({ op: "release", lease: acquisition.lease! });
				const kept = await client.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 150 });
				expect(kept.op === "wait" && kept.timedOut).toBe(true);
				await browser.ping();
			} finally {
				browser?.close();
				legacy.close();
			}
		});
	}, 20_000);

	it.each(["describe", "list"] as const)(
		"keeps a legacy %s adopter's attached browser until its socket closes and reconnect grace ends",
		async adoption => {
			await withBroker(async (client, _other, project, runtime) => {
				const legacy = await legacyClient(runtime);
				let browser: { ping(): Promise<void>; close(): void } | undefined;
				try {
					if (adoption === "list") {
						// The old ensure API falls back to list after a rejected describe; a new browser can appear between them.
						await expect(legacy.request({ op: "describe", name: NAME })).rejects.toThrow("Unknown daemon");
					}
					const acquisition = await opened(client, browserSpec(project));
					const described = await legacy.request(
						adoption === "describe" ? { op: "describe", name: NAME } : { op: "list" },
					);
					const daemon =
						described.op === "describe"
							? described.daemon
							: described.op === "list"
								? described.daemons.find(item => item.name === NAME)
								: undefined;
					if (!daemon) throw new Error("Legacy client could not adopt");
					browser = await attach(daemon);
					await browser.ping();
					await client.request({ op: "release", lease: acquisition.lease! });
					const kept = await client.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 150 });
					expect(kept.op === "wait" && kept.timedOut).toBe(true);
					await browser.ping();
					browser.close();
					legacy.close();
					await stopped(client, NAME, DAEMON_RESUME_LEASE_GRACE_MS + 5_000);
					// The unrelated project-host/control connection remains live after cleanup.
					expect((await client.request({ op: "ping" })).op).toBe("ping");
				} finally {
					browser?.close();
					legacy.close();
				}
			});
		},
		30_000,
	);

	it("keeps a disconnected holder's reconnect grace after another adopter opens and releases", async () => {
		await withBroker(async (client, other, project) => {
			const disconnected = Promise.withResolvers<void>();
			const connections = new Set<IpcConnection>();
			const start = IpcConnection.prototype.start;
			// Only other's client/server socket pair starts here; client is already connected.
			const observeClose = spyOn(IpcConnection.prototype, "start").mockImplementation(
				function (this: IpcConnection, onLine, onClose) {
					const socket = this;
					connections.add(socket);
					start.call(socket, onLine, reason => {
						onClose(reason);
						connections.delete(socket);
						if (connections.size === 0) disconnected.resolve();
					});
				},
			);
			try {
				const spec = browserSpec(project);
				const owner = await opened(other, spec);
				const child = Process.fromPid(owner.daemon.pid!);
				observeClose.mockRestore();
				other.close();
				// The broker's real close callback has dropped the lease and recorded its grace.
				await disconnected.promise;
				const adopter = await opened(client, spec);
				expect(adopter.daemon.pid).toBe(owner.daemon.pid);
				await client.request({ op: "release", lease: adopter.lease! });
				const held = await client.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 3_000 });
				expect(held.op === "wait" && held.timedOut).toBe(true);
				expect(child?.status()).toBe(ProcessStatus.Running);
				await stopped(client, NAME, DAEMON_RESUME_LEASE_GRACE_MS + 5_000);
				expect(child?.status()).not.toBe(ProcessStatus.Running);
				expect((await client.request({ op: "ping" })).op).toBe("ping");
			} finally {
				observeClose.mockRestore();
			}
		});
	}, 30_000);

	it("cancels a pending connection attempt when its last reconnect subscriber is removed", async () => {
		using dir = TempDir.createSync("@omp-browser-reconnect-cancel-");
		const client = await createDaemonBrokerClient(dir.path(), { runtimeDir: path.join(dir.path(), "runtime") });
		const requests = spyOn(client, "request").mockRejectedValue(new Error("Unexpected connection attempt"));
		// No IPC listener or child runs here; only the pending reconnect timer is under test.
		vi.useFakeTimers();
		const removeReconnect = client.onReconnect(() => {});
		try {
			removeReconnect();
			vi.advanceTimersByTime(150);
			expect(requests).not.toHaveBeenCalled();
		} finally {
			removeReconnect();
			client.close();
			requests.mockRestore();
			vi.useRealTimers();
		}
	});

	it("releases the lease granted by a late ready answer after the caller aborts open", async () => {
		await withBroker(async (client, _other, project) => {
			const spec = browserSpec(project);
			spec.args = [
				"-e",
				'await Bun.stdin.stream().getReader().read(); console.log("READY"); setInterval(() => {}, 1000)',
			];
			spec.ready = { log: "READY", timeoutMs: 10_000 };
			const controller = new AbortController();
			const opening = client.request({ op: "open", spec, policy: POLICY }, controller.signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			const deadline = performance.now() + 5_000;
			let pid: number | undefined;
			while (performance.now() < deadline) {
				const listed = await client.request({ op: "list" });
				if (listed.op === "list") pid = listed.daemons.find(daemon => daemon.name === NAME)?.pid;
				if (pid !== undefined) break;
				await Bun.sleep(10);
			}
			expect(pid).toBeDefined();
			controller.abort();
			expect(((await opening) as Error).message).toContain("aborted");
			await client.request({ op: "send", name: NAME, data: "ready\n" });
			await stopped(client);
			expect((await client.request({ op: "ping" })).op).toBe("ping");
		});
	}, 20_000);

	it("replays repeatedly failed completions without dropping any active browser lease", async () => {
		await withBroker(async (client, _other, project) => {
			const spec = browserSpec(project);
			const first = await opened(client, spec);
			const second = await opened(client, browserSpec(project, "omp.browser.headed"));
			let reconnects = 0;
			const removeReconnect = client.onReconnect(() => {
				reconnects++;
			});
			const completed = Promise.withResolvers<void>();
			const ids: string[] = [];
			const removeSink = client.onCompletion("completion-owner", message => {
				ids.push(message.completionId);
				if (ids.length < 3) throw new Error("completion consumer not ready");
				completed.resolve();
			});
			try {
				await client.request({
					op: "start",
					owner: "completion-owner",
					spec: { ...spec, name: "completed-service", ready: undefined, args: ["-e", "process.exit(3)"] },
				});
				await completed.promise;
				expect(new Set(ids).size).toBe(1);
				expect(reconnects).toBe(0);
				expect((await snapshot(client)).pid).toBe(first.daemon.pid);
				expect((await snapshot(client, "omp.browser.headed")).pid).toBe(second.daemon.pid);
				await client.request({ op: "release", lease: first.lease! });
				await client.request({ op: "release", lease: second.lease! });
				await stopped(client);
				await stopped(client, "omp.browser.headed");
			} finally {
				removeSink();
				removeReconnect();
			}
		});
	}, 25_000);

	it("retakes every still-active lease after a real socket loss and survives the reconnect grace", async () => {
		await withBroker(async (client, other, project, runtime) => {
			const connect = IpcConnection.connect.bind(IpcConnection);
			let connection: IpcConnection | undefined;
			// other has not connected yet. Capture its real socket without replacing transport behavior.
			const capture = spyOn(IpcConnection, "connect").mockImplementation(async (endpoint, options) => {
				const result = await connect(endpoint, options);
				if (endpoint === daemonBrokerEndpoint(runtime)) connection = result;
				return result;
			});
			let first: UnitLease | undefined;
			let second: UnitLease | undefined;
			try {
				const spec = browserSpec(project);
				first = new UnitLease(other, { spec, policy: POLICY }, await opened(other, spec));
				const headed = browserSpec(project, "omp.browser.headed");
				second = new UnitLease(other, { spec: headed, policy: POLICY }, await opened(other, headed));
				capture.mockRestore();
				if (!connection) throw new Error("No real broker connection captured");
				const reconnected = Promise.withResolvers<void>();
				const removeReconnect = other.onReconnect(() => reconnected.resolve());
				connection.destroy();
				await reconnected.promise;
				removeReconnect();
				// Without retake, the disconnect grace ends and both processes die here.
				const held = await client.request({
					op: "wait",
					name: NAME,
					for: "exit",
					timeoutMs: DAEMON_RESUME_LEASE_GRACE_MS + 300,
				});
				expect(held.op === "wait" && held.timedOut).toBe(true);
				expect((await snapshot(client)).pid).toBe(first.daemon.pid);
				expect((await snapshot(client, "omp.browser.headed")).pid).toBe(second.daemon.pid);
				await first.release();
				await second.release();
				await stopped(client);
				await stopped(client, "omp.browser.headed");
			} finally {
				capture.mockRestore();
				await first?.release();
				await second?.release();
			}
		});
	}, 35_000);

	it("leaves a replacement generation alive after old release, stop, and retake requests race it", async () => {
		await withBroker(async (client, other, project) => {
			const spec = browserSpec(project);
			const old = await opened(client, spec);
			const replacement = await other.request({ op: "open", spec, policy: POLICY, replace: true });
			if (replacement.op !== "open" || !replacement.lease) throw new Error("Replacement was not acquired");
			expect(replacement.daemon.id).not.toBe(old.daemon.id);
			await Promise.all([
				client.request({ op: "release", lease: old.lease! }),
				client.request({
					op: "stop",
					name: NAME,
					id: old.daemon.id,
					startedAt: old.daemon.startedAt,
					timeoutMs: 100,
				}),
			]);
			await expect(
				client.request({ op: "open", spec, id: old.daemon.id, startedAt: old.daemon.startedAt, awaitReady: false }),
			).rejects.toThrow("generation");
			expect((await snapshot(client)).pid).toBe(replacement.daemon.pid);
			await other.request({ op: "release", lease: replacement.lease });
			await stopped(client);
		});
	}, 20_000);

	it("fences stale retakes and stops across an explicit restart that retains the daemon id", async () => {
		await withBroker(async (client, _other, project) => {
			const spec = browserSpec(project);
			const acquisition = await opened(client, spec);
			const restarted = await client.request({ op: "restart", name: NAME });
			if (restarted.op !== "restart") throw new Error("Browser did not restart");
			expect(restarted.daemon.id).toBe(acquisition.daemon.id);
			await client.request({
				op: "stop",
				name: NAME,
				id: acquisition.daemon.id,
				generation: acquisition.generation,
				timeoutMs: 100,
			});
			await expect(
				client.request({
					op: "open",
					spec,
					id: acquisition.daemon.id,
					generation: acquisition.generation,
					awaitReady: false,
				}),
			).rejects.toThrow("generation");
			const held = await client.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 150 });
			expect(held.op === "wait" && held.timedOut).toBe(true);
			await client.request({ op: "release", lease: acquisition.lease! });
			await stopped(client);
		});
	}, 20_000);

	it("returns a timed-out open's late lease while its real broker and host connections remain alive", async () => {
		await withBroker(async (client, _other, project, runtime) => {
			const grant = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<void>();
			try {
				await withProxy(
					project,
					runtime,
					async operation => {
						const result = await client.request(operation);
						if (operation.op === "open") {
							grant.resolve();
							await answer.promise;
						}
						return result;
					},
					async proxy => {
						const opening = proxy
							.request({ op: "open", spec: browserSpec(project), policy: POLICY, awaitReady: false })
							.then(
								() => undefined,
								(error: unknown) => error,
							);
						await grant.promise;
						const ready = await client.request({ op: "wait", name: NAME, for: "ready", timeoutMs: 5_000 });
						expect(ready.op === "wait" && !ready.timedOut).toBe(true);
						// The client timeout is real: fake clocks cannot drive this live IPC/process boundary.
						const failure = await opening;
						expect(failure).toBeInstanceOf(Error);
						expect((failure as Error).message).toContain("timed out");
						answer.resolve();
						await stopped(client);
						expect((await proxy.request({ op: "ping" })).op).toBe("ping");
					},
				);
			} finally {
				answer.resolve();
			}
		});
	}, 45_000);
});
